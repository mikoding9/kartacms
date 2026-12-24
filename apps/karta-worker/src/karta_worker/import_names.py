"""What a layer's field may say of a file in a zip (D-190).

One of two ways holds for a whole import. Either the file is named after the feature
(``A-12_1.jpg``, or anything in a folder ``A-12``): ``values``. Or the field holds the
file's name (``IMG_1234.jpg``): ``files``.

karta-app compares them with ``lower(normalize(<field>, NFC))``, so they are written the
same way here. The order matters: of a file's names only the first that some feature has
counts, so that ``A-12_1`` finds the feature ``A-12_1`` if there is one, before ``A-12``.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable
from dataclasses import dataclass

# _1, -1, " 1", (1) and " (1)", at the end of a name: the second photo of one thing.
_COUNTER = re.compile(r"(?:[_\- ][0-9]{1,3}| ?\([0-9]{1,3}\))$")
# Each file has all its folders as names; a made-up path could have hundreds.
MAX_FOLDERS = 10


@dataclass(frozen=True, slots=True)
class Names:
    values: list[str]
    files: list[str]


def _lower(text: str) -> str:
    """Letter by letter, as PostgreSQL does it.

    ``str.lower`` looks at the whole word for a Greek sigma, and makes two characters of
    the Turkish capital İ; the names would then differ from the field's.
    """
    return "".join(c.lower()[0] for c in text)


def written(name: str) -> str:
    return _lower(unicodedata.normalize("NFC", name)).strip()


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
    # Of `.jpg` and `A-12.` the part before the last dot; a name without one is whole.
    stem = (name.rpartition(".")[0] or name).strip()
    candidates = [stem, _COUNTER.sub("", stem)]
    candidates += reversed(folders[common:][-MAX_FOLDERS:])
    values = dict.fromkeys(written(c) for c in candidates)
    return Names([v for v in values if v], [written(name)])


__all__ = ["Names", "common_folders", "names", "written"]
