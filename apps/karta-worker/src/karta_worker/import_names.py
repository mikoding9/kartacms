"""What a layer's field may say of a file in a zip (D-190).

One of three ways holds for a whole import. The file is named after the feature
(``A-12_1.jpg``): ``values``. Or its folder is (anything in ``A-12/``): ``folders``. Or the
field holds the file's name (``IMG_1234.jpg``): ``files``. Names and folders are kept apart,
because ``17/1.jpg`` is the first photo of 17, and says nothing of 1.

karta-app compares them without regard to capitals, both sides made lower by PostgreSQL, so
here they are only written in one form (NFC). The order in each list matters: ``A-12_1``
finds the feature ``A-12_1`` if there is one, before ``A-12``.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable
from dataclasses import dataclass

# _1, -1, " 1", (1) and " (1)", at the end of a name: the second photo of one thing.
_COUNTER = re.compile(r"(?:[_\- ][0-9]{1,3}| ?\([0-9]{1,3}\))$")
# .jpg, .mp4: but not the end of `Tree 1.5` or `St. Mary`.
_EXTENSION = re.compile(r"\.(?![0-9]+$)[A-Za-z0-9]{1,5}$")
# Each file has all its folders as names; a made-up path could have hundreds.
MAX_FOLDERS = 10


@dataclass(frozen=True, slots=True)
class Names:
    values: list[str]
    folders: list[str]
    files: list[str]


def _written(names: Iterable[str]) -> list[str]:
    """In one form, without repeats, and none that is empty."""
    forms = (unicodedata.normalize("NFC", name).strip() for name in names)
    return [form for form in dict.fromkeys(forms) if form]


def common_folders(paths: Iterable[str]) -> int:
    """How many folders, from the outside in, hold everything in the zip."""
    common: list[str] | None = None
    for path in paths:
        folders = path.split("/")[:-1]
        if common is None:
            common = folders
            continue
        same = 0
        for a, b in zip(common, folders, strict=False):
            if a != b:
                break
            same += 1
        common = common[:same]
    return len(common or [])


def names(path: str, common: int) -> Names:
    """The names of the file at ``path``, whose first ``common`` folders hold everything."""
    *folders, name = path.split("/")
    name = name.strip()
    stem = _EXTENSION.sub("", name).strip() or name
    return Names(
        values=_written([stem, _COUNTER.sub("", stem)]),
        folders=_written(reversed(folders[common:][-MAX_FOLDERS:])),
        files=_written([name]),
    )


__all__ = ["Names", "common_folders", "names"]
