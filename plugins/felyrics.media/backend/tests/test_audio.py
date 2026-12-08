"""Audio decoding error tests. Standard library plus av.

Run with: python -m unittest discover -s plugins/felyrics.media/backend/tests -v
"""

import tempfile
import unittest
from pathlib import Path

from support import write_flac
from felyrics_host.errors import ServiceError
from felyrics_media.audio import decode, probe


class AudioTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)

    def test_error_codes_are_classified(self):
        with self.assertRaises(ServiceError) as caught:
            decode(self.dir / "nope.flac")

        self.assertEqual(caught.exception.code, "felyrics.media/open-failed")

        source = self.dir / "notes.txt"
        source.write_text("this is not audio", encoding="utf-8")

        with self.assertRaises(ServiceError) as caught:
            probe(source)

        self.assertEqual(caught.exception.code, "felyrics.media/open-failed")

        source = self.dir / "music.flac"
        write_flac(source, rate=16000, layout="mono", frames=1600)

        with self.assertRaises(ServiceError) as caught:
            decode(source, layout="no-such-layout")

        self.assertEqual(caught.exception.code, "felyrics.media/unsupported-format")


if __name__ == "__main__":
    unittest.main()
