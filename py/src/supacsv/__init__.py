"""supacsv — The simplest, fastest RFC 4180 CSV/TSV parser and encoder for Python."""

from __future__ import annotations

from . import csv, stream
from .bytes import bytes
from .parse import detect_delimiter, detect_newline, parse
from .stringify import stringify

__version__ = "1.0.0"
__all__ = [
    "__version__",
    "bytes",
    "csv",
    "detect_delimiter",
    "detect_newline",
    "parse",
    "stream",
    "stringify",
]
