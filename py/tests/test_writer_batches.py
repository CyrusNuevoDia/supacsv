from __future__ import annotations

import csv as stdlib_csv
import gc
import importlib
import importlib.util
import io
import random
import subprocess
import sys
import weakref
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest

from supacsv import csv


# Long exact-container runs surround each exceptional row. Distinct values make
# dropped, duplicated, or reordered records visible even on the plain path.
def _records() -> list[tuple[str, ...]]:
    field = "0123456789abcdef" * 2
    return [(str(i), field, "space here", field, "end") for i in range(32773)]


@pytest.mark.parametrize("newline", [None, "", "\n", "\r\n"])
def test_bulk_rows_preserve_seek_position_and_newline_state(
    newline: str | None,
) -> None:
    rng = random.Random(5202)
    fields = ["", "c,d", 'e"f', "cr\rx", "lf\nx", "both\r\nx", "é", "界", "🚀"]
    rows: list[list[str] | tuple[str, ...]] = list(_records())
    # Consecutive special records include zero, one, and more than 64 columns.
    for width in (0, 1, 3, 6, 73):
        row = rng.choices(fields, k=width)
        rows[len(rows) // 2 : len(rows) // 2] = [row, tuple(row)]
    rows.extend([[""], [], ["end", "before NUL"], ["NUL\0", "", "", "", "last"]])

    def write(factory: Callable[..., Any]) -> tuple[object, int, object, str]:
        output = io.StringIO("old contents", newline=newline)
        output.seek(2)
        writer = factory(output)
        error = None
        try:
            writer.writerows(tuple(rows))
        except stdlib_csv.Error as exc:  # The running stdlib decides NUL behavior.
            error = (type(exc), exc.args)
        return error, output.tell(), output.newlines, output.getvalue()

    assert write(csv.writer) == write(stdlib_csv.writer)


def test_bulk_rows_observe_list_edits_before_a_conversion_fails() -> None:
    def write(factory: Callable[..., Any]) -> tuple[list[int], object, str]:
        output = io.StringIO()
        writer = factory(output)
        rows: list[Any] = list(_records())
        seen: list[int] = []

        class Stop:
            def __str__(self) -> str:
                seen.append(output.tell())
                raise MemoryError("conversion failed")

        class Change(list[str]):
            def __iter__(self) -> Iterator[str]:
                seen.append(output.tell())
                # Reallocation and deletion invalidate any saved outer list slots.
                rows[-1:] = [["appended"], [Stop()], ["unreachable"]] * 3
                writer.writerow(["nested"])
                return super().__iter__()

        rows.insert(len(rows) // 2, Change(["from subclass"]))
        with pytest.raises(MemoryError) as caught:
            writer.writerows(rows)
        writer.writerow(["after failure"])
        return seen, caught.value.args, output.getvalue()

    assert write(csv.writer) == write(stdlib_csv.writer)


@pytest.mark.parametrize("action", ["raise", "ignore"])
def test_bulk_dicts_preserve_order_across_key_layouts(action: str) -> None:
    class Split:
        pass

    names = ["first", "second", "third", "fourth", "fifth"]
    a, b = Split(), Split()
    for name in names:
        setattr(a, name, name)
    for name in reversed(names):
        setattr(b, name, "split " + name)
    delattr(b, names[2])
    setattr(b, names[2], 'reinserted,"value')

    names_copy = [name.encode().decode() for name in names]
    sparse: dict[Any, Any] = dict.fromkeys(range(32))
    sparse.update(zip(reversed(names_copy), names))
    for temporary_key in range(32):
        del sparse[temporary_key]
    plain = dict(zip(names, ["a", "b", "c", "d", "e"]))
    run_length = 32773
    extra: dict[Any, str] = {**plain, 42: "unexpected"}
    special = [
        vars(a),
        vars(b),
        sparse,
        dict(zip(names_copy, reversed(names))),
        {},
        {names[0]: "only"},
        extra,
        plain,
    ]
    rows = [plain] * run_length + special + [vars(b)] * run_length

    def write(factory: Callable[..., Any]) -> tuple[object, str]:
        output = io.StringIO(newline="")
        writer = factory(output, names, restval="missing", extrasaction=action)
        error = None
        try:
            writer.writerows(tuple(rows))
        except ValueError as exc:
            error = (type(exc), exc.args)
        writer.writerow(plain)
        return error, output.getvalue()

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


@pytest.mark.parametrize("width", [0, 1, 4, 65])
def test_bulk_dicts_encode_empty_and_wide_schemas(width: int) -> None:
    names = [f"key{i}" for i in range(width)]
    values = dict.fromkeys(names, "")
    rows = [values] * 8197
    if width:
        rows.append({names[-1]: 'quote,"'})

    def write(factory: Callable[..., Any]) -> str:
        output = io.StringIO()
        writer = factory(output, names, extrasaction="ignore")
        writer.writerows(rows)
        return output.getvalue()

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


def test_bulk_dicts_observe_late_projection_and_input_mutations() -> None:
    def write(factory: Callable[..., Any]) -> tuple[list[int], str]:
        output = io.StringIO()
        names = ["a", "b", "c", "d", "e"]
        writer = factory(output, names)
        plain = dict(zip(names, names))
        rows: list[dict[str, Any]] = [plain] * 32773
        marks: list[int] = []

        class Change(str):
            def __str__(self) -> str:
                raise AssertionError("str subclasses are already strings")

        class Reenter:
            def __str__(self) -> str:
                marks.append(output.tell())
                names[:] = ["e", "a", "added"]
                writer.restval = "live"
                writer.extrasaction = "ignore"
                rows[-1]["added"] = "changed"
                rows.append({"a": "appended"})
                writer.writerow({"e": Change("nested")})
                return "converted"

        rows.insert(len(rows) // 2, {**plain, "b": Reenter()})
        rows[-1] = {"a": "last"}
        writer.writerows(rows)
        return marks, output.getvalue()

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


@pytest.mark.parametrize("failure", [MemoryError, OverflowError])
def test_text_wrapper_buffer_can_change_rows_and_fail_one_write(
    failure: type[Exception],
) -> None:
    def write(factory: Callable[..., Any]) -> tuple[list[bytes], object, bytes]:
        rows: list[Any] = [("ok",) * 5] * 20000
        rows.extend([["trigger"] * 5, ["old"] * 5, ["unreachable"] * 5])
        seen: list[bytes] = []

        class Buffer(io.BytesIO):
            def write(self, data: Any, /) -> int:
                if b"trigger" in data:
                    seen.append(bytes(data))
                    rows[-2] = ["changed"] * 5
                if b"changed" in data:
                    seen.append(bytes(data))
                    raise failure("lower buffer")
                return super().write(data)

        raw = Buffer()
        with io.TextIOWrapper(
            raw, encoding="utf-8", newline="", write_through=True
        ) as f:
            writer = factory(f)
            with pytest.raises(failure) as caught:
                writer.writerows(rows)
            writer.writerow(["resumed"])
            f.flush()
            return seen, caught.value.args, raw.getvalue()

    assert write(csv.writer) == write(stdlib_csv.writer)


def test_real_file_stops_at_first_unencodable_record(tmp_path: Path) -> None:
    rows = [("leading", "comma,", 'quote"', "é", "🚀")] * 1000
    rows.extend([("bad", "\ud800", "", "", ""), ("unreachable", "", "", "", "")])

    def write(factory: Callable[..., Any], path: Path) -> tuple[object, int, bytes]:
        with path.open("w", encoding="utf-8", newline="") as output:
            writer = factory(output)
            with pytest.raises(UnicodeEncodeError) as caught:
                writer.writerows(rows)
            position = output.tell()
            writer.writerow(["resumed", "embedded\r\nnewline"])
        return caught.value.args, position, path.read_bytes()

    assert write(csv.writer, tmp_path / "actual.csv") == write(
        stdlib_csv.writer, tmp_path / "expected.csv"
    )


@pytest.mark.parametrize("dicts", [False, True])
def test_writer_cycle_is_collectable_after_fallback(dicts: bool) -> None:
    class Sink:
        writer: Any

        def write(self, text: str) -> int:
            return len(text)

    class Cell:
        def __str__(self) -> str:
            return "converted"

    def make_cycle(module: Any) -> weakref.ReferenceType[Sink]:
        sink = Sink()
        sink.writer = module.DictWriter(sink, ["key"]) if dicts else module.writer(sink)
        row = {"key": Cell()} if dicts else [Cell()]
        sink.writer.writerows([row])
        return weakref.ref(sink)

    references = [make_cycle(module) for module in (stdlib_csv, csv)]
    gc.collect()
    assert all(ref() is None for ref in references)


def _probe_writer_allocation_failures() -> None:
    hooks = importlib.import_module("_testcapi")
    install, remove = hooks.set_nomemory, hooks.remove_mem_hooks
    rows = [(str(i), "x", "y", "z", "last") for i in range(100)]
    rows[50] = ("long" * 100, "x", "y", "z", "last")
    # A long first record and more than a MiB of ASCII also exercise the
    # first speculative reserve, which must retry before committing that row.
    large = [(str(i), "x" * 144, "end", "", "") for i in range(9000)]
    large[0] = ("first", "x" * 330, "end", "", "")
    for sample in (rows, large):
        reference = io.StringIO()
        stdlib_csv.writer(reference).writerows(sample)
        expected = reference.getvalue()
        csv.writer(io.StringIO()).writerows(sample)

        for index in range(32):
            output = io.StringIO()
            writer = csv.writer(output)
            write = writer.writerows
            gc.collect()
            try:
                install(index, index + 1)
                try:
                    write(sample)
                finally:
                    remove()
            except MemoryError:
                text = output.getvalue()
                assert expected.startswith(text) and (not text or text.endswith("\r\n"))
            else:
                text = output.getvalue()
                assert text == expected
            assert output.tell() == len(text)
            assert writer.writerow(["resumed"]) == 9
            assert output.getvalue() == text + "resumed\r\n"


@pytest.mark.skipif(
    sys.platform == "emscripten" or importlib.util.find_spec("_testcapi") is None,
    reason="Requires subprocesses and CPython allocator test hooks",
)
def test_stringio_allocation_failure_keeps_whole_records_once() -> None:
    # The hooks affect the process allocator, so keep them outside pytest.
    subprocess.run(
        [
            sys.executable,
            "-c",
            "from tests.test_writer_batches import _probe_writer_allocation_failures; "
            "_probe_writer_allocation_failures()",
        ],
        check=True,
        cwd=Path(__file__).resolve().parents[1],
    )


@pytest.mark.parametrize("delimiter", [",", "\t", ";"])
def test_bulk_utf8_writerows_matches_stdlib(delimiter: str) -> None:
    """Exercise parallel UTF-8 bulk writerows across Latin-1, UCS-2, UCS-4, quotes."""
    base_rows: list[list[Any]] = []
    samples = [
        ("Aéroport", 'Montréal, "QC"', "東京", "🚀✈️", 42, 3.14, True, None),
        ("Zürich", "plain", "Ελλάδα", "café;bar", -7, -0.0, False, ""),
        ("ASCII", "only", "row", "here", 0, 1.5, True, "ok"),
    ]
    for i in range(10_000):
        s = samples[i % len(samples)]
        base_rows.append([str(i), *s])
    # Insert a lone surrogate and an embedded newline near the end to exercise
    # graceful bailout from UTF-8 bulk into the per-row fallback.
    base_rows.insert(9_500, ["surrogate", "\ud800", "ok", "", 1, 2.0, False, None, ""])
    base_rows.insert(
        9_600, ["newline", "line1\nline2", "ok", "", 1, 2.0, False, None, ""]
    )

    actual = io.StringIO()
    expected = io.StringIO()
    csv.writer(actual, delimiter=delimiter).writerows(base_rows)
    stdlib_csv.writer(expected, delimiter=delimiter).writerows(base_rows)
    assert actual.getvalue() == expected.getvalue()
    assert actual.tell() == expected.tell()
