"""Tests for the video decoder and the two protocol methods on top of it.

Run with: python -m unittest discover -s plugins/felyrics.media/backend/tests -v
"""

import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

from support import (
    call,
    job_dirs,
    job_file,
    staging_dirs,
    write_flac,
    write_video,
)
from felyrics_host import runtime
from felyrics_host.ctx import KIND_FILE, STAGING_PREFIX
from felyrics_host.errors import ServiceError
from felyrics_media import serve, video


class VideoTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)
        self.cache = self.dir / "cache"
        runtime.configure(self.cache)
        self.clip = self.dir / "clip.mp4"
        write_video(self.clip, width=64, height=48, count=3, rate=10)
        self.song = self.dir / "song.flac"
        write_flac(self.song, rate=8000, layout="mono", frames=800)

    def test_frames_reports_the_frame_time_when_step_misses_a_frame(self):
        # 10 fps has frames at 0.0, 0.1, 0.2; a 0.15 step must answer with the
        # 0.2 frame and say so, instead of labelling it 0.15.
        shots = list(video.frames(self.clip, start=0.0, step=0.15, count=2))

        self.assertEqual([shot.requested for shot in shots], [0.0, 0.15])
        self.assertEqual([round(shot.at, 3) for shot in shots], [0.0, 0.2])

    def test_frames_scales_the_aspect_and_stops_at_the_end(self):
        shots = list(video.frames(self.clip, count=1, width=32))

        # 64x48 scaled to 32 wide is 24 high: the aspect ratio is kept, not the
        # height the caller happened to imagine.
        self.assertEqual(shots[0].pixels.shape, (24, 32, 3))

        shots = list(video.frames(self.clip, start=5.0, step=0.1, count=2))

        self.assertEqual(shots, [])

    def test_frames_method_writes_one_png_per_still(self):
        response = call(
            "video-frames", {"path": str(self.clip), "step": 0.1, "count": 2}
        )
        result = response["result"]

        self.assertEqual(len(result["frames"]), 2)
        self.assertEqual((result["width"], result["height"]), (64, 48))
        self.assertNotIn("dir", result)

        directory = job_file(self.cache, result["frames"][0]["url"]).parent

        self.assertEqual(directory, job_dirs(self.cache, "frames")[0])

        for entry in result["frames"]:
            written = job_file(self.cache, entry["url"])

            self.assertTrue(written.is_file())
            self.assertEqual(written.read_bytes()[:8], b"\x89PNG\r\n\x1a\n")

        self.assertEqual(staging_dirs(self.cache), [])

    def test_the_method_writes_each_png_before_the_next_frame_arrives(self):
        # Streaming, not "collect then write": by the time the consumer asks for
        # the second frame, the first one is already a file in staging.
        on_disk = []

        def dying(*args, **kwargs):
            yield video.Frame(requested=0.0, at=0.0, pixels=np.zeros((4, 6, 3), np.uint8))
            on_disk.extend(sorted(staging_dirs(self.cache)[0].rglob("*.png")))
            raise RuntimeError("the decoder died")

        with mock.patch.object(video, "frames", dying):
            response = call("video-frames", {"path": str(self.clip), "count": 3})

        self.assertEqual(response["error"]["code"], "core/internal")
        self.assertEqual(len(on_disk), 1)
        self.assertEqual(job_dirs(self.cache, "frames"), [])
        self.assertEqual(staging_dirs(self.cache), [])
        self.assertEqual(serve._context._staged_jobs, {})

    def test_a_failed_frame_request_keeps_the_previous_stills(self):
        # A request that dies halfway is a request whose paths nobody received,
        # so the batch it was going to replace must still be on disk.
        call("video-frames", {"path": str(self.clip), "step": 0.1, "count": 2})
        before = sorted(job_dirs(self.cache, "frames")[0].rglob("*.png"))

        def dying(*args, **kwargs):
            yield video.Frame(requested=0.0, at=0.0, pixels=np.zeros((4, 6, 3), np.uint8))
            raise ServiceError("felyrics.media/decode-failed", "the decoder died")

        with mock.patch.object(video, "frames", dying):
            response = call("video-frames", {"path": str(self.clip), "count": 3})

        self.assertEqual(response["error"]["code"], "felyrics.media/decode-failed")
        self.assertEqual(sorted(job_dirs(self.cache, "frames")[0].rglob("*.png")), before)
        self.assertEqual(len(job_dirs(self.cache, "frames")), 1)
        self.assertEqual(staging_dirs(self.cache), [])
        self.assertEqual(serve._context._staged_jobs, {})

    def test_an_empty_frame_request_publishes_nothing(self):
        response = call(
            "video-frames",
            {"path": str(self.clip), "start": 5.0, "step": 0.1, "count": 2},
        )

        self.assertEqual(response["result"]["frames"], [])
        self.assertEqual(
            (response["result"]["width"], response["result"]["height"]), (0, 0)
        )
        self.assertEqual(job_dirs(self.cache, "frames"), [])
        self.assertEqual(staging_dirs(self.cache), [])

    def test_retention_ignores_another_staging_directory(self):
        call("video-frames", {"path": str(self.clip), "count": 1})
        bucket = self.cache / "jobs" / "felyrics.media"
        staging = bucket / f"{STAGING_PREFIX}other"
        staging.mkdir()
        (staging / KIND_FILE).write_text("frames", encoding="utf-8")

        response = call("video-frames", {"path": str(self.clip), "count": 1})

        self.assertIn("result", response)
        self.assertTrue(staging.is_dir())
        self.assertEqual(len(job_dirs(self.cache, "frames")), 1)
        self.assertEqual(staging_dirs(self.cache), [staging])

    def test_a_frame_request_keeps_the_decoded_audio(self):
        # The renderer can still be playing the decoded audio while the timeline
        # asks for thumbnails, so each kind of result clears only its own bucket.
        audio = job_file(self.cache, call("decode", {"path": str(self.song)})["result"]["url"])
        call("video-frames", {"path": str(self.clip), "count": 1})

        self.assertTrue(audio.is_file())
        self.assertEqual(len(job_dirs(self.cache, "audio")), 1)
        self.assertEqual(len(job_dirs(self.cache, "frames")), 1)

    def test_frames_method_rejects_values_outside_the_range(self):
        response = call(
            "video-frames", {"path": str(self.clip), "count": video.MAX_FRAMES + 1}
        )

        self.assertEqual(response["error"]["code"], "felyrics.media/bad-request")

        response = call("video-frames", {"path": str(self.clip), "step": 0})

        self.assertEqual(response["error"]["code"], "felyrics.media/bad-request")

        response = call("video-frames", {"path": str(self.clip), "width": 8})

        self.assertEqual(response["error"]["code"], "felyrics.media/bad-request")

    def test_frames_method_rejects_a_time_that_is_not_finite(self):
        # JSON has literals for NaN and Infinity, and `json.loads` accepts them.
        # Every bound check is false against them, so without a check of its own
        # the request would succeed and come back with no stills and no reason.
        for name, value in (
            ("start", float("nan")),
            ("start", float("inf")),
            ("step", float("inf")),
        ):
            with self.subTest(name=name, value=value):
                response = call("video-frames", {"path": str(self.clip), name: value})

                self.assertEqual(response["error"]["code"], "felyrics.media/bad-request")
                self.assertIn("finite", response["error"]["message"])


if __name__ == "__main__":
    unittest.main()
