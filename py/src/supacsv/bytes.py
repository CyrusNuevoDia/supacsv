"""RFC 4180 CSV/TSV UTF-8 bytes encoding."""

from __future__ import annotations

import builtins as _builtins

from . import _core
from .types import EncodeCastOption, EncodeInput, HeaderOption

__all__ = ["bytes"]


def bytes(
    data: EncodeInput,
    *,
    delimiter: str = ",",
    newline: str = "\r\n",
    header: HeaderOption | None = None,
    cast: EncodeCastOption = True,
) -> _builtins.bytes:
    """Serialize rows (list of dicts/lists) or columnar dicts into UTF-8 bytes."""
    return _core.bytes_py(
        data,
        delimiter=delimiter,
        newline=newline,
        header=header,
        cast=cast,
    )
