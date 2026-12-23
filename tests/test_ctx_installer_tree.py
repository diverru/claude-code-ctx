import tempfile
import unittest
from pathlib import Path

from ctx_installer.tree_comparer import TreeComparer


class TestTreeComparer(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.left = Path(self.directory.name) / "left"
        self.right = Path(self.directory.name) / "right"
        for side in (self.left, self.right):
            (side / "hooks").mkdir(parents=True)
            (side / "hooks/register.ts").write_text("same")

    def test_engine_marks_and_nested_types_are_ignored(self) -> None:
        (self.right / ".in_use").write_text("1")
        (self.right / ".orphaned_at").write_text("1")
        (self.right / "hooks/types").mkdir()
        (self.right / "hooks/types/generated.d.ts").write_text("x")
        (self.left / "types").mkdir()

        self.assertEqual(TreeComparer.get_differences(self.left, self.right), [])

    def test_content_difference_of_equal_size_is_found(self) -> None:
        (self.right / "hooks/register.ts").write_text("diff")

        differences = TreeComparer.get_differences(self.left, self.right)

        self.assertEqual(len(differences), 1)
        self.assertIn("register.ts", differences[0])

    def test_missing_and_extra_files_are_found(self) -> None:
        (self.left / "only-left.txt").write_text("x")
        (self.right / "only-right.txt").write_text("x")

        differences = TreeComparer.get_differences(self.left, self.right)

        self.assertEqual(len(differences), 2)


if __name__ == "__main__":
    unittest.main()
