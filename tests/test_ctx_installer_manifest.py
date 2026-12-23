import json
import os
import tempfile
import unittest
from pathlib import Path

from ctx_installer.errors import InstallerError, UnreadableFileError
from ctx_installer.manifest_store import ManifestStore
from ctx_installer.records import InstallLayout
from ctx_installer.stage import StageDirectory


class TestManifestStore(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.layout = InstallLayout.from_home(Path(self.directory.name))
        self.layout.manifest_file.parent.mkdir(parents=True)
        self.store = ManifestStore(
            marketplace_directory=self.layout.marketplace_directory,
            manifest_file=self.layout.manifest_file,
        )
        self.stage = StageDirectory(
            self.layout.marketplace_directory / "ctx-1.0.0.abcd1234"
        )
        self.other = StageDirectory(
            self.layout.marketplace_directory / "ctx-1.0.1.efgh5678"
        )

    def write_manifest(self, source: object) -> None:
        manifest = {
            "name": "claude-code-ctx",
            "owner": {"name": "local"},
            "plugins": [
                {"name": "ctx", "source": source, "description": "Context tools"}
            ],
        }
        self.layout.manifest_file.write_text(json.dumps(manifest))

    def test_previous_stage_comes_from_a_stage_source(self) -> None:
        self.write_manifest(self.stage.source_reference)

        previous = self.store.read_previous_stage()

        self.assertEqual(previous.path, self.stage.path)

    def test_an_object_source_names_no_previous_stage(self) -> None:
        self.write_manifest({"source": "github", "repo": "x/y"})

        self.assertIsNone(self.store.read_previous_stage())

    def test_a_foreign_manifest_is_refused_with_the_reason(self) -> None:
        self.layout.manifest_file.write_text('{"name": "other"}')

        with self.assertRaisesRegex(InstallerError, "not the ctx-only.*name"):
            self.store.read_previous_stage()

    def test_an_unreadable_manifest_is_not_called_foreign(self) -> None:
        self.write_manifest(self.stage.source_reference)
        self.layout.manifest_file.chmod(0)
        self.addCleanup(self.layout.manifest_file.chmod, 0o600)
        if os.access(self.layout.manifest_file, os.R_OK):
            self.skipTest("the file is readable despite mode 0")

        with self.assertRaisesRegex(UnreadableFileError, "Cannot read"):
            self.store.read_previous_stage()

    def test_stage_in_use_follows_the_manifest(self) -> None:
        self.assertFalse(self.store.is_stage_in_use(self.stage))
        self.write_manifest(self.stage.source_reference)
        self.assertTrue(self.store.is_stage_in_use(self.stage))
        self.assertFalse(self.store.is_stage_in_use(self.other))

    def test_an_unreadable_or_wrong_shape_manifest_keeps_the_stage(self) -> None:
        for text in ["not json", '{"name": "other"}', "[]"]:
            with self.subTest(text=text):
                self.layout.manifest_file.write_text(text)

                self.assertTrue(self.store.is_stage_in_use(self.stage))


if __name__ == "__main__":
    unittest.main()
