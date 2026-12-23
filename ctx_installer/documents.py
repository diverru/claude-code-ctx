from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, RootModel

from ctx_installer.codes import PluginIdentity

# Files of the Claude engine or the user hold keys this installer does not know,
# so they allow extra keys and validate only what is read.
FOREIGN_FILE = ConfigDict(strict=True, extra="allow")
# marketplace.json is written by this installer alone, so its shape is closed.
OWN_FILE = ConfigDict(strict=True, extra="forbid")


class JsonObject(RootModel[dict[str, Any]]):
    """A file that must hold one JSON object of any content."""

    model_config = ConfigDict(strict=True)


class PluginManifest(BaseModel):
    model_config = FOREIGN_FILE

    name: str
    version: str = Field(pattern=r"^[0-9A-Za-z][0-9A-Za-z._+-]*$")


class MarketplaceSource(BaseModel):
    model_config = FOREIGN_FILE

    source: Literal["directory"]
    path: str


class KnownMarketplace(BaseModel):
    model_config = FOREIGN_FILE

    source: MarketplaceSource


class InstalledPlugin(BaseModel):
    model_config = FOREIGN_FILE

    scope: str
    version: str | None = None
    install_path: str | None = Field(default=None, alias="installPath")


class InstalledPluginMap(BaseModel):
    model_config = FOREIGN_FILE

    ctx_plugins: list[InstalledPlugin] = Field(
        default_factory=list, alias=PluginIdentity.PLUGIN_KEY
    )


class InstalledPluginIndex(BaseModel):
    model_config = FOREIGN_FILE

    version: Literal[2]
    plugins: InstalledPluginMap


class ManagedPolicyDocument(BaseModel):
    """A managed settings file that someone else owns."""

    model_config = FOREIGN_FILE

    prepend_plugins: Any = Field(default=None, alias="prependPlugins")
    append_plugins: list[str] = Field(default_factory=list, alias="appendPlugins")
    enabled_plugins: dict[str, Any] = Field(
        default_factory=dict, alias="enabledPlugins"
    )
    extra_marketplaces: dict[str, Any] = Field(
        default_factory=dict, alias="extraKnownMarketplaces"
    )


class SettingsDocument(BaseModel):
    model_config = FOREIGN_FILE

    enabled_plugins: dict[str, Any] = Field(
        default_factory=dict, alias="enabledPlugins"
    )


class ManifestOwner(BaseModel):
    model_config = OWN_FILE

    name: str


class ManifestPluginEntry(BaseModel):
    model_config = OWN_FILE

    # Literal needs the text itself: "ctx" is PluginIdentity.PLUGIN_NAME.
    name: Literal["ctx"]
    # A marketplace allows an object source; one that is no stage path names no previous stage.
    source: Any
    description: str


class ExistingManifest(BaseModel):
    model_config = OWN_FILE

    # "claude-code-ctx" is PluginIdentity.MARKETPLACE_NAME.
    name: Literal["claude-code-ctx"]
    owner: ManifestOwner
    plugins: list[ManifestPluginEntry] = Field(min_length=1, max_length=1)
