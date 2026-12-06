from __future__ import annotations

import json
from pathlib import Path

import pytest

from supacsv import parse, stream

SPECTRUM_DIR = (
    Path(__file__).resolve().parents[2] / "ts" / "tests" / "fixtures" / "spectrum"
)
SPECTRUM_CASES = [
    "comma_in_quotes",
    "empty",
    "empty_crlf",
    "escaped_quotes",
    "json",
    "location_coordinates",
    "newlines",
    "newlines_crlf",
    "quotes_and_newlines",
    "simple",
    "simple_crlf",
    "utf8",
]


@pytest.mark.parametrize("name", SPECTRUM_CASES)
def test_csv_spectrum_compliance(name: str) -> None:
    csv_path = SPECTRUM_DIR / f"{name}.csv"
    csv_bytes = csv_path.read_bytes()
    csv_text = csv_bytes.decode("utf-8")
    expected = json.loads((SPECTRUM_DIR / f"{name}.json").read_text(encoding="utf-8"))

    assert parse(csv_text, header=True, cast=False) == expected
    assert parse(csv_bytes, header=True, cast=False) == expected
    assert parse(csv_path, header=True, cast=False) == expected
    assert list(stream.parse(csv_text, header=True, cast=False)) == expected
    assert list(stream.parse(csv_bytes, header=True, cast=False)) == expected
    assert list(stream.parse(csv_path, header=True, cast=False)) == expected
