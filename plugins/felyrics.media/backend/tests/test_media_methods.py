"""Tests for the media protocol methods, driven through the plugin's serve.

Run with: python -m unittest discover -s plugins/felyrics.media/backend/tests -v
"""

import tempfile
import unittest
from pathlib import Path
from unittest import mock

from support import call, job_dirs, job_file, staging_dirs, write_flac
from felyrics_host import runtime
from felyrics_media import serve
from felyrics_media.audio import probe


class MediaMethodsTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)
        self.cache = self.dir / "cache"
        runtime.configure(self.cache)
        self.source = self.dir / "music.flac"
        write_flac(self.source, rate=44100, layout="stereo", frames=4410)

    def test_decode_writes_a_flac_under_the_cache(self):
        response = call(
            "decode",
            {"path": str(self.source), "rate": 16000, "layout": "mono"},
        )

        result = response["result"]
        target = job_file(self.cache, result["url"])

        self.assertTrue(target.is_file())
        self.assertEqual(target.read_bytes()[:4], b"fLaC")
        self.assertEqual(target.parent.parent.parent, self.cache / "jobs")
        self.assertEqual(target.name, "audio.flac")
        self.assertEqual(result["sample_rate"], 16000)
        self.assertEqual(result["layout"], "mono")
        self.assertAlmostEqual(result["frames"], 1600, delta=2)
        self.assertEqual(len(job_dirs(self.cache, "audio")), 1)
        self.assertEqual(staging_dirs(self.cache), [])

        # The written file must be readable by the same decoder that wrote it.
        written = probe(target)

        self.assertEqual(written.sample_rate, 16000)
        self.assertEqual(written.layout, "mono")

    def test_decode_write_failure_keeps_the_previous_audio_and_no_staging(self):
        before = job_file(
            self.cache,
            call("decode", {"path": str(self.source)})["result"]["url"],
        ).parent

        with mock.patch.object(serve.audio, "save", side_effect=OSError("disk full")):
            response = call("decode", {"path": str(self.source)})

        self.assertEqual(response["error"]["code"], "core/internal")
        self.assertEqual(job_dirs(self.cache, "audio"), [before])
        self.assertEqual(staging_dirs(self.cache), [])
        self.assertEqual(serve._context._staged_jobs, {})

    def test_two_decodes_do_not_share_a_directory(self):
        first = job_file(self.cache, call("decode", {"path": str(self.source)})["result"]["url"])
        second = job_file(
            self.cache,
            call("decode", {"path": str(self.source)})["result"]["url"],
        )

        self.assertNotEqual(first.parent, second.parent)

    def test_bad_parameters_are_refused(self):
        response = call("probe", {})

        self.assertEqual(response["error"]["code"], "felyrics.media/bad-request")

        response = call("probe", {"path": str(self.dir / "nope.flac")})

        self.assertEqual(response["error"]["code"], "felyrics.media/open-failed")

        response = call("decode", {"path": str(self.source), "rate": "fast"})

        self.assertEqual(response["error"]["code"], "felyrics.media/bad-request")


if __name__ == "__main__":
    unittest.main()
