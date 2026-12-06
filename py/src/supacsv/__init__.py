"""supacsv — Drop-in Rust SIMD replacement for Python's standard library ``csv`` module.

Usage::

    import supacsv as csv
    # or:
    from supacsv import csv
"""

from __future__ import annotations

import sys

from . import csv
from .csv import (
    QUOTE_ALL,
    QUOTE_MINIMAL,
    QUOTE_NONE,
    QUOTE_NONNUMERIC,
    Dialect,
    DictReader,
    DictWriter,
    Error,
    Sniffer,
    excel,
    excel_tab,
    field_size_limit,
    get_dialect,
    list_dialects,
    reader,
    register_dialect,
    unix_dialect,
    unregister_dialect,
    writer,
)

__version__ = "1.0.0"

__all__ = [
    "QUOTE_ALL",
    "QUOTE_MINIMAL",
    "QUOTE_NONE",
    "QUOTE_NONNUMERIC",
    "Dialect",
    "DictReader",
    "DictWriter",
    "Error",
    "Sniffer",
    "__version__",
    "csv",
    "excel",
    "excel_tab",
    "field_size_limit",
    "get_dialect",
    "list_dialects",
    "reader",
    "register_dialect",
    "unix_dialect",
    "unregister_dialect",
    "writer",
]

if sys.version_info >= (3, 12):
    QUOTE_STRINGS: int = getattr(csv, "QUOTE_STRINGS")
    QUOTE_NOTNULL: int = getattr(csv, "QUOTE_NOTNULL")
    __all__.extend(["QUOTE_STRINGS", "QUOTE_NOTNULL"])
