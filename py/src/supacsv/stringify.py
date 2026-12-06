"""RFC 4180 CSV/TSV string encoding."""

from __future__ import annotations

from . import _core
from .types import EncodeCastOption, EncodeInput, HeaderOption

__all__ = ["stringify"]


def stringify(
    data: EncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
) -> str:
    """Serialize rows (list of dicts/lists) or columnar dicts into a CSV/TSV str."""
    return _core.stringify_py(
        data,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=cast,
    )
