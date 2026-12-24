"""What a field may say of a file in a zip (karta_worker/import_names.py, D-190)."""

from __future__ import annotations

import unicodedata

import pytest

from karta_worker.import_names import common_folders, names


@pytest.mark.parametrize(
    ("path", "values", "files"),
    [
        ("A-12.jpg", ["a-12", "a"], ["a-12.jpg"]),
        ("A-12_1.jpg", ["a-12_1", "a-12"], ["a-12_1.jpg"]),
        ("A-12-1.jpg", ["a-12-1", "a-12"], ["a-12-1.jpg"]),
        ("A-12 1.jpg", ["a-12 1", "a-12"], ["a-12 1.jpg"]),
        ("A-12(2).jpg", ["a-12(2)", "a-12"], ["a-12(2).jpg"]),
        ("A-12 (2).JPG", ["a-12 (2)", "a-12"], ["a-12 (2).jpg"]),
        ("A-12_1234.jpg", ["a-12_1234"], ["a-12_1234.jpg"]),  # no counter has four digits
        ("A-12_1_2.jpg", ["a-12_1_2", "a-12_1"], ["a-12_1_2.jpg"]),  # only one is taken off
        ("A-12/IMG_1.jpg", ["img_1", "img", "a-12"], ["img_1.jpg"]),
        ("trees/A-12/x.jpg", ["x", "a-12", "trees"], ["x.jpg"]),
        ("A-12/A-12.jpg", ["a-12", "a"], ["a-12.jpg"]),  # no repeats
        ("12.jpg", ["12"], ["12.jpg"]),
        ("2024-06-01.jpg", ["2024-06-01", "2024-06"], ["2024-06-01.jpg"]),
        (
            unicodedata.normalize("NFD", "Straße Ö 5.jpg"),
            ["straße ö 5", "straße ö"],
            ["straße ö 5.jpg"],
        ),
        # The stem must not become empty.
        ("_1.jpg", ["_1"], ["_1.jpg"]),
        ("(1).jpg", ["(1)"], ["(1).jpg"]),
        (" (1).jpg", ["(1)"], ["(1).jpg"]),
        (".jpg", [".jpg"], [".jpg"]),  # never asked: it is ignored
        ("A-12", ["a-12", "a"], ["a-12"]),
        ("a.b.jpg", ["a.b"], ["a.b.jpg"]),
        (" A 7 .jpg", ["a 7", "a"], ["a 7 .jpg"]),
        # As PostgreSQL makes them lower: one letter at a time.
        ("İZMİR.jpg", ["izmir"], ["izmir.jpg"]),
        ("ΟΔΟΣ.jpg", ["οδοσ"], ["οδοσ.jpg"]),
        ("٣_٣.jpg", ["٣_٣"], ["٣_٣.jpg"]),  # other digits are no counter
    ],
)
def test_names(path: str, values: list[str], files: list[str]) -> None:
    found = names(path, 0)
    assert (found.values, found.files) == (values, files)


def test_a_folder_that_holds_everything_is_no_name() -> None:
    paths = ["photos/2024/A-12/x.jpg", "photos/2024/A-13/x.jpg", "photos/2024/y.jpg"]
    common = common_folders(paths)
    assert common == 2
    assert names(paths[0], common).values == ["x", "a-12"]
    assert names(paths[2], common).values == ["y"]


@pytest.mark.parametrize(
    ("paths", "common"),
    [
        ([], 0),
        (["a.jpg"], 0),
        (["a/b.jpg"], 1),
        (["a/b.jpg", "c.jpg"], 0),
        (["a/b/1.jpg", "a/bc/1.jpg"], 1),
        (["a/b/1.jpg", "a/b/c/1.jpg"], 2),
    ],
)
def test_common_folders(paths: list[str], common: int) -> None:
    assert common_folders(paths) == common


def test_a_made_up_path_has_few_names() -> None:
    found = names("/".join(str(i) for i in range(400)) + "/x.jpg", 0)
    assert found.values == ["x", *(str(i) for i in range(399, 389, -1))]
