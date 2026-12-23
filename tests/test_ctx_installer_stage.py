import io
import shutil
import tarfile
import tempfile
import unittest
from pathlib import Path

from ctx_installer.errors import InstallerError
from ctx_installer.stage import StageDirectory


class TestStageDirectory(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.marketplace = Path(self.directory.name)

    def test_a_stage_name_is_accepted(self) -> None:
        stage = StageDirectory.from_source(self.marketplace, "./ctx-1.2.3.abcd1234")
        self.assertEqual(stage.path, self.marketplace / "ctx-1.2.3.abcd1234")

    def test_other_sources_are_not_stages(self) -> None:
        for source in [
            "./ctx-1.2.3.abc",
            "./ctx-1.2.3.abcdef",
            "./ctx-1.2.3.abcdefg",
            "./ctx-1.2.3.abcdefghij",
            "./other-1.2.3.abcd1234",
            "./nested/ctx-1.2.3.abcd1234",
            "ctx-1.2.3.abcd1234",
            "./ctx-1.2.3.abcd1234/..",
        ]:
            with self.subTest(source=source):
                self.assertIsNone(StageDirectory.from_source(self.marketplace, source))

    def test_archive_outside_the_stage_is_rejected(self) -> None:
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w") as tar:
            info = tarfile.TarInfo("../escape.txt")
            info.size = 1
            tar.addfile(info, io.BytesIO(b"x"))
        stage = StageDirectory.create(self.marketplace, "1.0.0")

        with self.assertRaises(InstallerError):
            stage.extract(buffer.getvalue())

        self.assertFalse((self.marketplace / "escape.txt").exists())

    def test_remove_clears_the_marker_when_the_stage_is_gone(self) -> None:
        stage = StageDirectory.create(self.marketplace, "1.0.0")
        shutil.rmtree(stage.path)

        stage.remove()

        self.assertFalse(stage.marker.exists())

    def test_create_writes_the_marker_beside_the_stage(self) -> None:
        stage = StageDirectory.create(self.marketplace, "1.0.0")

        self.assertTrue(stage.path.is_dir())
        self.assertTrue(stage.marker.is_file())
        self.assertEqual(stage.marker.parent, self.marketplace)


if __name__ == "__main__":
    unittest.main()
