from tap import Tap


class InstallerArguments(Tap):
    """Install or upgrade the ctx mod from origin/main into the shared Claude plugins."""

    assignments: list[str]
    managed: bool = False  # Install as the organization's mod; asks for sudo.
    unmanaged: bool = False  # Remove the organization's copy, install the personal one.
    claude: str = ""  # Path of the claude binary; default: claude on PATH.

    def configure(self) -> None:
        self.add_argument(
            "assignments",
            nargs="+",
            metavar="PROFILE=DIR",
            help="Profile a or b and the physical absolute config dir of its account.",
        )
