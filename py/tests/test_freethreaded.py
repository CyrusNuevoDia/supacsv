"""Concurrency and free-threaded CPython (PEP 703 / 3.14t / 3.15t) tests."""

from __future__ import annotations

import array
import builtins
import csv as stdlib_csv
import io
import sys
import sysconfig
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor

import pytest

import supacsv
from supacsv import csv as scsv


def test_gil_stays_disabled_on_freethreaded_build() -> None:
    if sysconfig.get_config_var("Py_GIL_DISABLED") == 1:
        is_gil_enabled = getattr(sys, "_is_gil_enabled", None)
        assert callable(is_gil_enabled)
        assert not is_gil_enabled()


@pytest.mark.skipif(
    sys.platform == "emscripten",
    reason="Pyodide/Emscripten does not support spawning OS threads",
)
def test_concurrent_reader_dictreader_writer_dictwriter() -> None:
    header = ["id", "name", "note", "amount"]
    rows = [
        [str(i), f"user_{i}", f'hello, "world" {i}\nline2', f"{i}.25"]
        for i in range(400)
    ]

    buf = io.StringIO()
    stdlib_csv.writer(buf).writerow(header)
    stdlib_csv.writer(buf).writerows(rows)
    csv_text = buf.getvalue()
    expected_rows = [header, *rows]
    expected_dicts = [dict(zip(header, r, strict=True)) for r in rows]

    def worker(idx: int) -> None:
        got_rows = list(scsv.reader(io.StringIO(csv_text)))
        assert got_rows == expected_rows

        got_dicts = list(scsv.DictReader(io.StringIO(csv_text)))
        assert got_dicts == expected_dicts

        out = io.StringIO()
        scsv.writer(out).writerows(expected_rows)
        assert out.getvalue() == csv_text

        dout = io.StringIO()
        dw = scsv.DictWriter(dout, fieldnames=header)
        dw.writeheader()
        dw.writerows(expected_dicts)
        assert dout.getvalue() == csv_text

        # Exercise single-row writerow path as well
        sout = io.StringIO()
        sw = scsv.writer(sout)
        for r in expected_rows[:50]:
            sw.writerow(r)
        assert list(scsv.reader(io.StringIO(sout.getvalue()))) == expected_rows[:50]

        assert idx >= 0

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(worker, i) for i in range(16)]
        for fut in futures:
            fut.result()


@pytest.mark.skipif(
    sys.platform == "emscripten",
    reason="Pyodide/Emscripten does not support spawning OS threads",
)
def test_concurrent_high_level_api() -> None:
    if sysconfig.get_config_var("Py_GIL_DISABLED") == 1:
        is_gil_enabled = getattr(sys, "_is_gil_enabled", None)
        assert callable(is_gil_enabled)
        assert not is_gil_enabled()

    lines = ["id,name,score,active"]
    for i in range(400):
        active = "true" if i % 2 == 0 else "false"
        lines.append(f'{i},"user_{i}",{i}.5,{active}')
    csv_text = "\r\n".join(lines) + "\r\n"
    csv_bytes = csv_text.encode("utf-8")

    expected_rows = [
        {"id": i, "name": f"user_{i}", "score": i + 0.5, "active": i % 2 == 0}
        for i in range(400)
    ]
    expected_ids = array.array("q", range(400))
    expected_scores = array.array("d", (i + 0.5 for i in range(400)))
    expected_names = tuple(f"user_{i}" for i in range(400))
    expected_active = tuple(i % 2 == 0 for i in range(400))
    frozendict_type: type[object] | None = (
        getattr(builtins, "frozendict") if sys.version_info >= (3, 15) else None
    )

    def worker(idx: int) -> None:
        parsed_str = supacsv.loads(csv_text)
        assert parsed_str == expected_rows

        parsed_bytes = supacsv.loads(csv_bytes)
        assert parsed_bytes == expected_rows

        encoded = supacsv.dumps(parsed_str)
        assert supacsv.loads(encoded) == expected_rows

        cols = supacsv.loads(csv_bytes, layout="columns")
        assert isinstance(cols, Mapping)
        if frozendict_type is not None:
            assert isinstance(cols, frozendict_type)
        assert cols["id"] == expected_ids
        assert cols["score"] == expected_scores
        assert cols["name"] == expected_names
        assert cols["active"] == expected_active

        streamed = list(supacsv.stream.loads(csv_bytes))
        assert streamed == expected_rows

        assert idx >= 0

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(worker, i) for i in range(16)]
        for fut in futures:
            fut.result()

    if sysconfig.get_config_var("Py_GIL_DISABLED") == 1:
        is_gil_enabled = getattr(sys, "_is_gil_enabled", None)
        assert callable(is_gil_enabled)
        assert not is_gil_enabled()
