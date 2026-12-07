"""supacsv — Fast RFC 4180 CSV/TSV parser, encoder, and stdlib ``csv`` drop-in."""

from __future__ import annotations

from . import csv, stream
from .api import detect_delimiter, detect_newline, dump, dumps, load, loads

__version__ = "0.1.0"

__all__ = [
    "csv",
    "detect_delimiter",
    "detect_newline",
    "dump",
    "dumps",
    "load",
    "loads",
    "stream",
]
