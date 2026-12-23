import filecmp
from pathlib import Path


class TreeComparer:
    """Compares two directory trees by file content."""

    @classmethod
    def get_differences(cls, left: Path, right: Path) -> list[str]:
        filecmp.clear_cache()
        return cls._collect(
            filecmp.dircmp(
                left,
                right,
                # The engine marks a cached copy with .in_use and .orphaned_at and may generate types/.
                ignore=[".in_use", ".orphaned_at", "types"],
            )
        )

    @classmethod
    def _collect(cls, comparison: filecmp.dircmp[str]) -> list[str]:
        differences = [
            f"Only in {comparison.left}: {name}" for name in comparison.left_only
        ]
        differences += [
            f"Only in {comparison.right}: {name}" for name in comparison.right_only
        ]
        differences += [
            f"Different types: {comparison.left}/{name}"
            for name in comparison.common_funny
        ]
        for name in comparison.common_files:
            first = Path(comparison.left) / name
            second = Path(comparison.right) / name
            if not filecmp.cmp(first, second, shallow=False):
                differences.append(f"Files differ: {first} and {second}")
        for subcomparison in comparison.subdirs.values():
            differences += cls._collect(subcomparison)
        return differences
