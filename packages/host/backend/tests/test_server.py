"""Protocol tests for the host runtime. Standard library only.

Run with: python -m unittest discover -s packages/host/backend/tests -v
"""

import io
import json
import sys
import unittest
from contextlib import redirect_stderr
from pathlib import Path

# The venv's import path names both package roots once provisioning has run.
# the host backend, so this suite finds its package from the checkout.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from felyrics_host.errors import ServiceError
from felyrics_host.server import (
    MAX_LINE_BYTES,
    MAX_PAYLOAD_BYTES,
    METHODS,
    PLUGIN_METHODS,
    PROTOCOL_VERSION,
    PluginMethod,
    respond,
    serve,
)


def parse(line):
    return respond(line)


class RespondTest(unittest.TestCase):
    def test_a_plugin_method_is_dispatched(self):
        PLUGIN_METHODS[("fixtures.echo", "echo")] = PluginMethod(
            "fixtures.echo", frozenset(), lambda params: {"echo": params}
        )

        try:
            response = parse(
                '{"v":1,"id":6,"method":"fixtures.echo/echo","params":{"hi":1}}'
            )
        finally:
            del PLUGIN_METHODS[("fixtures.echo", "echo")]

        self.assertEqual(response["result"], {"echo": {"hi": 1}})

        # A bare short name is not the backend's wire form any more: the
        # TypeScript face owns the public table and always sends `<id>/<short>`.
        bare = parse('{"v":1,"id":6,"method":"echo"}')

        self.assertEqual(bare["error"]["code"], "protocol/unknown-method")

    def test_a_result_over_the_payload_bound_is_refused(self):
        PLUGIN_METHODS[("fixtures.echo", "huge")] = PluginMethod(
            "fixtures.echo",
            frozenset(),
            lambda params: "x" * (MAX_PAYLOAD_BYTES + 1),
        )

        try:
            response = parse('{"v":1,"id":4,"method":"fixtures.echo/huge"}')
        finally:
            del PLUGIN_METHODS[("fixtures.echo", "huge")]

        # The answer is refused as a whole: a partial result would be read as
        # a well-formed but incomplete value by the caller.
        self.assertEqual(response["id"], 4)
        self.assertEqual(response["error"]["code"], "protocol/oversize")

    def test_a_declared_plugin_error_keeps_its_code(self):
        def refuse(params):
            raise ServiceError("fixtures.echo/open-failed", "cannot open it")

        PLUGIN_METHODS[("fixtures.echo", "refuse")] = PluginMethod(
            "fixtures.echo", frozenset({"open-failed"}), refuse
        )

        try:
            response = parse('{"v":1,"id":7,"method":"fixtures.echo/refuse"}')
        finally:
            del PLUGIN_METHODS[("fixtures.echo", "refuse")]

        self.assertEqual(
            response["error"],
            {"code": "fixtures.echo/open-failed", "message": "cannot open it"},
        )

    def test_an_undeclared_plugin_error_becomes_internal(self):
        def refuse(params):
            raise ServiceError("fixtures.echo/surprise", "not in the manifest")

        PLUGIN_METHODS[("fixtures.echo", "refuse")] = PluginMethod(
            "fixtures.echo", frozenset({"open-failed"}), refuse
        )

        try:
            response = parse('{"v":1,"id":8,"method":"fixtures.echo/refuse"}')
        finally:
            del PLUGIN_METHODS[("fixtures.echo", "refuse")]

        self.assertEqual(response["error"]["code"], "core/internal")
        self.assertIn("fixtures.echo/surprise", response["error"]["message"])
        self.assertEqual(
            response["error"]["data"], {"originalCode": "fixtures.echo/surprise"}
        )

    def test_a_host_error_code_passes_through(self):
        codes = (
            ("core/not-ready", "the job kind is not declared"),
            ("protocol/bad-request", "the host refused the parameters"),
        )

        for code, message in codes:
            def refuse(params, code=code, message=message):
                raise ServiceError(code, message)

            PLUGIN_METHODS[("fixtures.echo", "refuse")] = PluginMethod(
                "fixtures.echo", frozenset(), refuse
            )

            try:
                response = parse('{"v":1,"id":10,"method":"fixtures.echo/refuse"}')
            finally:
                del PLUGIN_METHODS[("fixtures.echo", "refuse")]

            self.assertEqual(response["error"]["code"], code)

        def refuse(params):
            raise ServiceError("core/not-ready", "the host is not ready")

        METHODS["refuse"] = refuse

        try:
            response = parse('{"v":1,"id":5,"method":"refuse"}')
        finally:
            del METHODS["refuse"]

        self.assertEqual(response["id"], 5)
        self.assertEqual(
            response["error"],
            {"code": "core/not-ready", "message": "the host is not ready"},
        )

    def test_handler_crash_answers_without_dying(self):
        def boom(params):
            raise RuntimeError("handler exploded")

        METHODS["boom"] = boom

        try:
            with redirect_stderr(io.StringIO()) as stderr:
                response = parse('{"v":1,"id":4,"method":"boom"}')

            self.assertEqual(response["id"], 4)
            self.assertEqual(response["error"]["code"], "core/internal")
            self.assertIn("handler exploded", stderr.getvalue())
        finally:
            del METHODS["boom"]

    def test_a_request_from_another_version_is_refused_with_the_id(self):
        response = parse('{"v":2,"id":9,"method":"ping"}')

        # The id survives so the caller can pair the refusal with its request.
        self.assertEqual(response["id"], 9)
        self.assertEqual(
            response["error"]["code"], "protocol/version-mismatch"
        )
        self.assertIn("protocol version 1", response["error"]["message"])
        # Both versions travel as fields, so a client can render them without
        # parsing the sentence above.
        self.assertEqual(
            response["error"]["data"],
            {"declared": 2, "expected": PROTOCOL_VERSION},
        )

    def test_a_request_without_a_version_is_refused(self):
        response = parse('{"id":10,"method":"ping"}')

        self.assertEqual(
            response["error"]["code"], "protocol/version-mismatch"
        )
        self.assertIn("none", response["error"]["message"])
        # "did not send it" is null, not a guess at a number.
        self.assertIsNone(response["error"]["data"]["declared"])

    def test_a_boolean_version_is_not_the_number_one(self):
        # `True == 1` in Python, so a plain equality test would accept this and
        # the TypeScript client would refuse the same answer. Both sides agree.
        response = parse('{"v":true,"id":11,"method":"ping"}')

        self.assertEqual(
            response["error"]["code"], "protocol/version-mismatch"
        )
        self.assertIn("True", response["error"]["message"])

    def test_a_request_without_an_integer_id_is_refused(self):
        # The id is how an answer is matched to a request, so it is checked
        # before anything else is read. A value that cannot be echoed back as the
        # same integer is refused instead of being passed through as text.
        for line in (
            '{"v":1,"method":"ping"}',
            '{"v":1,"id":"seven","method":"ping"}',
            '{"v":1,"id":true,"method":"ping"}',
            '{"v":1,"id":{"nested":1},"method":"ping"}',
        ):
            with self.subTest(line=line):
                response = parse(line)

                self.assertIsNone(response["id"])
                self.assertEqual(
                    response["error"]["code"], "protocol/bad-request"
                )
                self.assertIn("id", response["error"]["message"])


class ServeTest(unittest.TestCase):
    def test_writes_one_line_per_request_and_skips_blanks(self):
        stdin = io.StringIO(
            '{"v":1,"id":1,"method":"ping"}\n\n{"v":1,"id":2,"method":"ping"}\n'
        )
        stdout = io.StringIO()

        serve(stdin, stdout)

        lines = stdout.getvalue().splitlines()

        self.assertEqual(len(lines), 2)
        self.assertEqual([json.loads(line)["id"] for line in lines], [1, 2])

    def test_a_line_over_the_bound_is_refused_and_the_loop_continues(self):
        stdin = io.StringIO(
            "x" * (MAX_LINE_BYTES + 1)
            + "\n"
            + '{"v":1,"id":2,"method":"ping"}\n'
        )
        stdout = io.StringIO()

        serve(stdin, stdout)

        lines = [json.loads(line) for line in stdout.getvalue().splitlines()]

        self.assertEqual(lines[0]["error"]["code"], "protocol/oversize")
        self.assertEqual(lines[1]["result"], {"pong": True})
