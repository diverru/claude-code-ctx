import os
import tempfile
import unittest
from pathlib import Path

from ctx_installer.account_parser import AccountParser
from ctx_installer.codes import ProfileName
from ctx_installer.errors import UsageError


class TestAccountParser(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(os.path.realpath(self.directory.name))
        self.first = self.root / "first"
        self.first.mkdir()
        self.second = self.root / "second"
        self.second.mkdir()

    def test_trailing_slashes_are_dropped(self) -> None:
        accounts = AccountParser.parse([f"a={self.first}//", f"b={self.second}"])

        self.assertEqual(
            [(account.profile, account.directory) for account in accounts],
            [(ProfileName.A, str(self.first)), (ProfileName.B, str(self.second))],
        )

    def test_wrong_arguments_are_rejected(self) -> None:
        link = self.root / "link"
        link.symlink_to(self.first)
        wrong = [
            [str(self.first)],
            [f"c={self.first}"],
            ["a=relative/path"],
            [f"a={self.root}/missing"],
            [f"a={link}"],
            [f"a={self.first}", f"a={self.second}"],
            [f"a={self.first}", f"b={self.first}"],
        ]
        for assignments in wrong:
            with self.subTest(assignments=assignments):
                with self.assertRaises(UsageError):
                    AccountParser.parse(assignments)


if __name__ == "__main__":
    unittest.main()
