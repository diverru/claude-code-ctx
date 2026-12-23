import unittest

from pydantic import ValidationError

from ctx_installer.documents import (
    InstalledPlugin,
    JsonObject,
    SettingsDocument,
)


class TestDocuments(unittest.TestCase):
    def test_snake_case_names_are_not_accepted_as_aliases(self) -> None:
        settings = SettingsDocument.model_validate(
            {"enabled_plugins": {"ctx@claude-code-ctx": True}}
        )
        plugin = InstalledPlugin.model_validate(
            {"scope": "user", "install_path": "/somewhere"}
        )

        self.assertEqual(settings.enabled_plugins, {})
        self.assertIsNone(plugin.install_path)

    def test_the_engine_names_are_accepted(self) -> None:
        settings = SettingsDocument.model_validate(
            {"enabledPlugins": {"ctx@claude-code-ctx": True}}
        )
        plugin = InstalledPlugin.model_validate(
            {"scope": "user", "installPath": "/somewhere"}
        )

        self.assertEqual(settings.enabled_plugins, {"ctx@claude-code-ctx": True})
        self.assertEqual(plugin.install_path, "/somewhere")

    def test_json_object_refuses_other_values(self) -> None:
        for value in [[], "text", 1, None]:
            with self.subTest(value=value):
                with self.assertRaises(ValidationError):
                    JsonObject.model_validate(value)


if __name__ == "__main__":
    unittest.main()
