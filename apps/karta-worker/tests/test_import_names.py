"""What a field may say of a file in a zip (karta_worker/import_names.py, D-190)."""

from __future__ import annotations

import unicodedata

import pytest

from karta_worker.import_names import common_folders, names


@pytest.mark.parametrize(
    ("path", "values", "folders"),
    [
        ("A-12.jpg", ["A-12", "A"], []),
        ("A-12_1.jpg", ["A-12_1", "A-12"], []),
        ("A-12-1.jpg", ["A-12-1", "A-12"], []),
        ("A-12 1.jpg", ["A-12 1", "A-12"], []),
        ("A-12(2).jpg", ["A-12(2)", "A-12"], []),
        ("A-12 (2).JPG", ["A-12 (2)", "A-12"], []),
        ("A-12_1234.jpg", ["A-12_1234"], []),  # no counter has four digits
        ("A-12_1_2.jpg", ["A-12_1_2", "A-12_1"], []),  # only one is taken off
        # The first photo of 17 is not one of 1: the folder is told apart from the name.
        ("17/1.jpg", ["1"], ["17"]),
        ("A-12/IMG_1.jpg", ["IMG_1", "IMG"], ["A-12"]),
        ("trees/A-12_1/x.jpg", ["x"], ["A-12_1", "trees"]),  # a folder has no counter
        ("a/a/x.jpg", ["x"], ["a"]),  # no repeats
        ("Tree 1.5/x.jpg", ["x"], ["Tree 1.5"]),
        # Only a real extension is taken off.
        ("Tree 1.5", ["Tree 1.5"], []),
        ("Tree 1.5.jpg", ["Tree 1.5"], []),
        ("St. Mary", ["St. Mary"], []),
        ("St. Mary.jpeg", ["St. Mary"], []),
        ("x.mp4", ["x"], []),
        ("x.abcdef", ["x.abcdef"], []),
        ("a.b.jpg", ["a.b"], []),
        ("2024-06-01.jpg", ["2024-06-01", "2024-06"], []),
        (unicodedata.normalize("NFD", "Ö/Straße Ö 5.jpg"), ["Straße Ö 5", "Straße Ö"], ["Ö"]),
        # The stem must not become empty.
        ("_1.jpg", ["_1"], []),
        (" (1).jpg", ["(1)"], []),
        (".jpg", [".jpg"], []),  # never asked: it is ignored
        ("A-12", ["A-12", "A"], []),
        (" A 7 .jpg", ["A 7", "A"], []),
        ("٣_٣.jpg", ["٣_٣"], []),  # other digits are no counter
        # PostgreSQL makes them lower, on both sides.
        ("İZMİR.jpg", ["İZMİR"], []),
    ],
)
def test_names(path: str, values: list[str], folders: list[str]) -> None:
    found = names(path, 0)
    assert (found.values, found.folders) == (values, folders)


def test_the_file_name_is_whole() -> None:
    assert names(unicodedata.normalize("NFD", "a/IMG_Ö.JPG"), 0).files == ["IMG_Ö.JPG"]


def test_a_folder_that_holds_everything_is_no_name() -> None:
    paths = ["photos/2024/A-12/x.jpg", "photos/2024/A-13/x.jpg", "photos/2024/y.jpg"]
    common = common_folders(paths)
    assert common == 2
    assert names(paths[0], common).folders == ["A-12"]
    assert names(paths[2], common).folders == []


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
    assert found.folders == [str(i) for i in range(399, 389, -1)]
