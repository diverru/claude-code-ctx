from enum import StrEnum


class ProfileName(StrEnum):
    A = "a"
    B = "b"


class PluginIdentity:
    """The identity of the plugin and its marketplace, shared by several classes."""

    PLUGIN_NAME = "ctx"
    MARKETPLACE_NAME = "claude-code-ctx"
    PLUGIN_KEY = "ctx@claude-code-ctx"
    PLUGIN_MANIFEST_PATH = ".claude-plugin/plugin.json"


class InstallMode(StrEnum):
    PERSONAL = "personal"
    MANAGED = "managed"
    UNMANAGED = "unmanaged"
