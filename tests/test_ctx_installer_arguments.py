import os
import tempfile
import unittest
from pathlib import Path

from ctx_installer.account_parser import AccountParser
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
        self.link = self.root / "link"
        self.link.symlink_to(self.first)

    def test_trailing_slashes_are_dropped_and_the_order_is_kept(self) -> None:
        directories = AccountParser.parse([f"{self.second}//", str(self.first)])

        self.assertEqual(directories, [str(self.second), str(self.first)])

    def test_a_symlinked_directory_is_kept_as_given(self) -> None:
        self.assertEqual(AccountParser.parse([f"{self.link}/"]), [str(self.link)])

    def test_wrong_arguments_are_rejected(self) -> None:
        file = self.root / "file"
        file.write_text("")
        wrong = [
            [""],
            ["relative/path"],
            [f"{self.root}/missing"],
            [str(file)],
            [f"a={self.first}"],
            [str(self.first), f"{self.first}/"],
            [str(self.first), str(self.link)],
        ]
        for arguments in wrong:
            with self.subTest(arguments=arguments):
                with self.assertRaises(UsageError):
                    AccountParser.parse(arguments)


if __name__ == "__main__":
    unittest.main()
