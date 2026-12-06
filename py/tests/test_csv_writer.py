from __future__ import annotations

import csv as stdlib_csv
import io
import sys
from collections.abc import Callable, Iterator
from typing import Any

import pytest

from supacsv import csv


class Sink:
    def __init__(self) -> None:
        self.records: list[str] = []
        self.lookups = 0

    def __getattribute__(self, name: str) -> Any:
        if name == "write":
            self.lookups += 1
        return super().__getattribute__(name)

    def write(self, text: str) -> object:
        self.records.append(text)
        return self


def test_minimal_writer_observes_each_write_and_preserves_code_points() -> None:
    actual, expected = Sink(), Sink()
    writer, oracle = csv.writer(actual), stdlib_csv.writer(expected)
    for row in (
        [],
        [None],
        [""],
        ("é", 'a"b', "x\ry", "x\ny", "a,b"),
        ("😀", "\udfff", "日本語"),
        (False, 1.00),
    ):
        assert writer.writerow(row) is actual
        assert oracle.writerow(row) is expected
        assert actual.records == expected.records
    assert actual.lookups == expected.lookups == 1

    def later_rows() -> Iterator[list[str]]:
        yield ["one"]
        assert actual.records[-1] == "one\r\n"
        yield ["two"]
        raise ValueError("late input error")

    with pytest.raises(ValueError, match="late input error"):
        writer.writerows(later_rows())
    assert actual.records[-2:] == ["one\r\n", "two\r\n"]


def test_minimal_writer_falls_back_before_user_callbacks() -> None:
    def write(factory: Callable[..., Any]) -> list[str]:
        sink = Sink()
        row: list[Any] = ["prefix"]

        class Cell:
            def __str__(self) -> str:
                row.append("added")
                return "converted"

        row.append(Cell())
        writer = factory(sink)
        assert writer.writerows([row]) is None
        return sink.records

    assert write(csv.writer) == write(stdlib_csv.writer)


def test_writer_uses_actual_code_points_in_a_subclassed_lineterminator() -> None:
    class Terminator(str):
        def __eq__(self, other: object) -> bool:
            raise AssertionError("writer compared a custom terminator")

    actual, expected = Sink(), Sink()
    terminator = Terminator("!")
    rows = [["a!b"], ["plain"]]
    stdlib_csv.writer(expected, lineterminator=terminator).writerows(rows)
    csv.writer(actual, lineterminator=terminator).writerows(rows)
    assert actual.records == expected.records


@pytest.mark.parametrize("many_rows", [False, True])
@pytest.mark.parametrize("prefix", ["outer", "東京"])
def test_cell_can_reenter_writer_mid_record(many_rows: bool, prefix: str) -> None:
    def write(factory: Callable[..., Any]) -> list[str]:
        sink = Sink()
        writer = factory(sink)

        class Cell:
            def __str__(self) -> str:
                if many_rows:
                    writer.writerows([["inner", "row"]])
                else:
                    writer.writerow(["inner", "row"])
                return "converted"

        writer.writerow([prefix, Cell(), "tail"])
        return sink.records

    assert write(csv.writer) == write(stdlib_csv.writer)


def test_minimal_writer_reentrant_callbacks() -> None:
    records: list[str] = []
    writer: Any

    class ReentrantSink:
        def write(self, record: str) -> int:
            records.append(record)
            if record == "outer\r\n":
                writer.writerows([["inner1"], ["inner2"]])
            return len(record)

    writer = csv.writer(ReentrantSink())
    writer.writerows([["outer"], ["after"]])
    assert records == ["outer\r\n", "inner1\r\n", "inner2\r\n", "after\r\n"]


@pytest.mark.parametrize("delimiter", [",", "0", "e", "F", "-"])
def test_minimal_writer_typed_fields_match_stdlib(delimiter: str) -> None:
    actual, expected = Sink(), Sink()
    rows: list[list[object]] = [
        [True, False, None, 2**63 - 1, -(2**63), 0],
        [-0.0, 0.0, 1.0, 1e20, 1e-5, 5e-324],
        [float("inf"), float("-inf"), float("nan")],
        [2**180, "fallback"],
    ]
    csv.writer(actual, delimiter=delimiter).writerows(rows)
    stdlib_csv.writer(expected, delimiter=delimiter).writerows(rows)
    assert actual.records == expected.records


@pytest.fixture
def restore_excel_dialect() -> Iterator[None]:
    # A named alias preserves the exact dialect object across registry changes.
    backup = "supacsv-test-excel-backup"
    stdlib_csv.register_dialect(backup, "excel")
    try:
        yield
    finally:
        stdlib_csv.register_dialect("excel", backup)
        stdlib_csv.unregister_dialect(backup)


def test_default_file_writer_keeps_captured_write_and_dialect(
    restore_excel_dialect: None,
) -> None:
    actual, expected = io.StringIO(), io.StringIO()
    stdlib_csv.register_dialect("excel", stdlib_csv.excel)
    csv.writer(io.StringIO())
    writer, oracle = (
        csv.writer(actual, "excel"),
        stdlib_csv.writer(expected, "excel"),
    )
    setattr(actual, "write", io.StringIO().write)
    setattr(expected, "write", io.StringIO().write)
    stdlib_csv.register_dialect("excel", delimiter="|")

    class Cell:
        def __str__(self) -> str:
            return "a,b|c"

    for w in (writer, oracle):
        w.writerows([["a,b"], ["日本", "x"], [Cell()], ["z"]])
    assert actual.getvalue() == expected.getvalue()
    current_actual, current_expected = io.StringIO(), io.StringIO()
    csv.writer(current_actual, "excel").writerow(["a|b", "c"])
    stdlib_csv.writer(current_expected, "excel").writerow(["a|b", "c"])
    assert current_actual.getvalue() == current_expected.getvalue()


def test_default_file_writer_checks_write_before_missing_dialect(
    restore_excel_dialect: None,
) -> None:
    stdlib_csv.unregister_dialect("excel")
    file = io.StringIO()
    for factory in (stdlib_csv.writer, csv.writer):
        with pytest.raises(stdlib_csv.Error, match="unknown dialect"):
            factory(file, "excel")
    setattr(file, "write", None)
    for factory in (stdlib_csv.writer, csv.writer):
        with pytest.raises(TypeError, match="write"):
            factory(file, "excel")


@pytest.mark.parametrize("value", ["nul\x00", "東京\x00"])
def test_writer_nul_matches_running_stdlib(value: str) -> None:
    actual, expected = io.StringIO(), io.StringIO()
    for factory, target in ((csv.writer, actual), (stdlib_csv.writer, expected)):
        writer = factory(target)
        if sys.version_info < (3, 11):
            with pytest.raises(stdlib_csv.Error, match="escape"):
                writer.writerow([value])
        else:
            writer.writerow([value])
    assert actual.getvalue() == expected.getvalue()


def test_wide_writer_keeps_latin1_surrogates_and_quoted_fields() -> None:
    actual, expected = Sink(), Sink()
    rows: list[list[object]] = [
        ["ø,é", '東"京', 42, "🚀\r\n", "é", None],
        ["\ud800", 1.5, "\udfff", "end"],
        ["界" * 16, '"' * 25, "🚀"],
        ["東京", "🚀"],
        ["latin1 after wide", "é"],
    ]
    csv.writer(actual).writerows(rows)
    stdlib_csv.writer(expected).writerows(rows)
    assert actual.records == expected.records


@pytest.mark.parametrize("delimiter", [",", "0", "e", "n", "-"])
def test_float_writerows_matches_stdlib_after_reentrant_mutation(
    delimiter: str,
) -> None:
    def write(factory: Callable[..., Any]) -> list[str]:
        values = [-0.0, 0.0, 1e-5, 1e20, float("inf"), float("-inf"), float("nan")]
        rows: list[list[object]] = [list(values) for _ in range(32)]
        sink = Sink()
        writer = factory(sink, delimiter=delimiter)

        class Cell:
            def __str__(self) -> str:
                rows[-1][:] = [1e-5, -0.0]
                writer.writerows([[1e-5], [float("nan")]])
                return "converted"

        rows.append([1e-5, Cell(), -0.0])
        # After these distinct values the cache stops probing on misses.
        rows.extend([[i + 0.125] for i in range(256)])
        rows.append([1.25])
        writer.writerows(rows)
        return sink.records

    assert write(csv.writer) == write(stdlib_csv.writer)
