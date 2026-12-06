from __future__ import annotations

import csv as stdlib_csv
import io
import random
import sys
from collections.abc import Callable, Iterator
from typing import Any, Literal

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


def test_stringio_batch_exposes_prior_rows_to_field_conversion() -> None:
    def write(factory: Callable[..., Any]) -> tuple[str, list[str]]:
        output = io.StringIO(newline="")
        writer = factory(output)
        seen = []

        class Cell:
            def __str__(self) -> str:
                seen.append(output.getvalue())
                output.seek(2)
                return "changed"

        rows: list[list[Any]] = [["a", "b,b", "c", 'd"', "e"]] * 12
        rows.append(["a", "b", Cell(), "d", "e"])
        writer.writerows(rows)
        return output.getvalue(), seen

    assert write(csv.writer) == write(stdlib_csv.writer)


def test_stringio_batch_error_preserves_observed_newlines() -> None:
    def write(factory: Callable[..., Any]) -> tuple[str, Any, int, str]:
        output = io.StringIO("seed", newline="")
        output.seek(sys.maxsize)
        rows = [["a", "b", "c", "d", "e"], ["a", "b", "c", "d", "later\nline"]]
        with pytest.raises(OverflowError) as caught:
            factory(output).writerows(rows)
        return str(caught.value), output.newlines, output.tell(), output.getvalue()

    assert write(csv.writer) == write(stdlib_csv.writer)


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
    writer, oracle = (
        csv.writer(actual, delimiter=delimiter),
        stdlib_csv.writer(expected, delimiter=delimiter),
    )
    for row in [*rows, *reversed(rows)]:
        assert writer.writerow(row) is actual
        assert oracle.writerow(row) is expected
    writer.writerows(rows)
    oracle.writerows(rows)
    assert actual.records == expected.records


@pytest.mark.parametrize("delimiter", [",", "a", "\t"])
def test_writer_quotes_special_bytes_at_word_boundaries(delimiter: str) -> None:
    rng = random.Random(1967)
    actual, expected = Sink(), Sink()
    rows: list[list[str]] = []
    for size in (1, 2, 3, 4, 7, 8, 15, 16, 17, 31, 32, 33, 63, 64, 65):
        for at in {0, size // 2, size - 1}:
            for mark in (delimiter, '"', "\r", "\n"):
                row: list[str] = ["z" * rng.randrange(1, 33) for _ in range(6)]
                row[rng.randrange(len(row))] = "z" * at + mark + "z" * (size - at - 1)
                rows.append(row)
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


def test_writer_dense_quotes_at_record_boundary_and_after_nul() -> None:
    # Four empty fields occupy four bytes. Doubling 1,020 quotes, surrounding
    # them with quotes and appending CRLF fills the 2 KiB record exactly.
    strings = ['"' * size for size in (1019, 1020, 1021)]
    rows = [["", "", "", "", value] for value in strings]
    actual, expected = io.StringIO(newline=""), io.StringIO(newline="")
    writer, oracle = csv.writer(actual), stdlib_csv.writer(expected)
    for row in [*rows, ["", "", "", "", "a\x00b"], *reversed(rows)]:
        assert _write_event(writer.writerow, row) == _write_event(oracle.writerow, row)
    assert _write_event(writer.writerows, rows) == _write_event(oracle.writerows, rows)
    assert actual.getvalue() == expected.getvalue()


def test_wide_writer_keeps_latin1_surrogates_and_quoted_fields() -> None:
    actual, expected = Sink(), Sink()
    unicode_row: list[object] = ["café", "東京", "🚀", "é", "大阪"]
    rows: list[list[object]] = [
        ["ø,é", '東"京', 42, "🚀\r\n", "é", None],
        ["\ud800", 1.5, "\udfff", "end"],
        ["界" * 16, '"' * 25, "🚀"],
        ["東京", "🚀"],
        ["latin1 after wide", "é"],
        *([unicode_row] * 8),
        ["\ud800", '\udfff"界', '"quote"', "é\r\n", "🚀"],
        ["", "plain", '"', 'a"b', "end"],
        ["é", None, 42, "界", "end"],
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


def _write_event(write: Callable[..., Any], *args: object, **kwds: object) -> object:
    try:
        return write(*args, **kwds)
    except Exception as exc:
        return type(exc), exc.args


def test_writer_argument_errors_follow_stdlib_write_lookup_order() -> None:
    def write(factory: Callable[..., Any]) -> tuple[list[object], int]:
        sink = Sink()

        class UnavailableTarget:
            @property
            def write(self) -> object:
                raise OSError("writer unavailable")

        events = [
            _write_event(factory),
            _write_event(factory, csvfile=sink),
            _write_event(factory, sink, "excel", None),
            _write_event(factory, 42, "excel", dialect="unix"),
            _write_event(factory, UnavailableTarget(), "excel", dialect="unix"),
            _write_event(factory, sink, "excel", dialect="unix"),
        ]
        return events, sink.lookups

    assert write(csv.writer) == write(stdlib_csv.writer)


def test_default_writer_dialect_is_independent_of_excel_registry(
    restore_excel_dialect: None,
) -> None:
    def write(factory: Callable[..., Any]) -> list[object]:
        results: list[object] = []
        for registered in (True, False):
            if registered:
                stdlib_csv.register_dialect("excel", delimiter="|")
            else:
                stdlib_csv.unregister_dialect("excel")
            target = io.StringIO()
            implicit = factory(target)
            explicit_none = factory(target, None)
            results.extend(
                [
                    implicit.dialect is explicit_none.dialect,
                    implicit.dialect is factory(target).dialect,
                    implicit.writerow(["a,b", "c|d"]),
                    explicit_none.writerow(["a,b", "c|d"]),
                ]
            )
            if registered:
                explicit = factory(target, "excel")
                results.append(explicit.writerow(["a,b", "c|d"]))
            else:
                results.append(_write_event(factory, target, "excel"))
            results.append(target.getvalue())
        return results

    assert write(csv.writer) == write(stdlib_csv.writer)


@pytest.mark.parametrize(
    "options",
    [
        {},
        {"delimiter": "🚀", "quotechar": "'", "lineterminator": "\n"},
        {"delimiter": " ", "skipinitialspace": True},
        {"quoting": csv.QUOTE_ALL, "doublequote": False, "escapechar": "\\"},
        {"quoting": csv.QUOTE_NONNUMERIC},
        {"quoting": csv.QUOTE_NONE, "escapechar": "\\"},
        {"quoting": csv.QUOTE_NONE, "quotechar": None},
        *(
            {"quoting": getattr(stdlib_csv, name)}
            for name in ("QUOTE_NOTNULL", "QUOTE_STRINGS")
            if hasattr(stdlib_csv, name)
        ),
    ],
)
def test_writer_seeded_rows_match_stdlib_dialects_and_quote_modes(
    options: dict[str, Any],
) -> None:
    values = [
        "",
        " ",
        "a b",
        None,
        False,
        333,
        -1.5,
        "é",
        "界",
        "\ud800",
        "🚀",
        ",",
        "'",
        '"',
        "\r",
        "\n",
        "\\",
        "\x00",
    ]
    rng = random.Random(414)
    rows = [rng.choices(values, k=rng.randrange(8)) for _ in range(200)]
    actual, expected = io.StringIO(), io.StringIO()
    writer, oracle = (
        csv.writer(actual, **options),
        stdlib_csv.writer(expected, **options),
    )
    for row in rows:
        assert _write_event(writer.writerow, row) == _write_event(oracle.writerow, row)
    assert actual.getvalue() == expected.getvalue()


def test_writer_iterable_errors_leave_completed_rows_and_can_resume() -> None:
    def write(factory: Callable[..., Any]) -> tuple[list[str], list[object]]:
        sink = Sink()
        writer = factory(sink)

        def failing_row() -> Iterator[str]:
            yield "partial"
            raise LookupError("field iterator failed")

        def rows() -> Iterator[object]:
            yield ["complete"]
            yield failing_row()
            yield ["unreachable"]

        events = [
            _write_event(writer.writerows, rows()),
            _write_event(writer.writerow, None),
            _write_event(writer.writerows, None),
        ]
        assert writer.writerow(b"ab") is sink
        assert writer.writerow(["again"]) is sink
        return sink.records, events

    assert write(csv.writer) == write(stdlib_csv.writer)


@pytest.mark.parametrize("extrasaction", ["raise", "RAISE", "ignore", "IgNoRe"])
def test_dict_writer_live_fieldnames_restval_and_extrasaction(
    extrasaction: str,
) -> None:
    def write(factory: Callable[..., Any]) -> tuple[str, list[object]]:
        target = io.StringIO()
        fields = ["a", "b", "a"]
        writer = factory(target, fields, restval="missing", extrasaction=extrasaction)
        events = [
            writer.fieldnames is fields,
            writer.extrasaction,
            writer.writeheader(),
        ]
        events.append(_write_event(writer.writerow, {"a": 42, "extra": True}))
        fields[:] = ["b", "extra", "a", "b"]
        writer.restval = None
        events.append(_write_event(writer.writerow, {"a": 42, "extra": True}))
        writer.fieldnames = ("a",)
        writer.extrasaction = "raise"
        events.append(_write_event(writer.writerow, {"a": 1, "b": 2, "other": 3}))
        writer.extrasaction = "ignore"
        events.append(_write_event(writer.writerows, [{"b": 2}, {"a": ""}]))
        return target.getvalue(), events

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


@pytest.mark.parametrize("action", ["raise", "ignore"])
def test_dict_writer_uses_mapping_callbacks_in_order(action: str) -> None:
    def write(factory: Callable[..., Any]) -> tuple[list[str], list[object]]:
        sink = Sink()
        fields = ["first", "second"]
        events: list[object] = []
        writer = factory(sink, fields, restval="before", extrasaction=action)

        class Row(dict[str, str]):
            def keys(self) -> Any:
                events.append("keys")
                return super().keys()

            def get(self, key: Any, default: Any = None) -> Any:
                events.append(("get", key, default))
                if key == "first":
                    writer.restval = "after"
                    fields.append("third")
                return super().get(key, default)

        assert writer.writerow(Row(first="present")) is sink
        return sink.records, events

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


@pytest.mark.parametrize("dialect", ["excel", "unix"])
def test_dict_writer_callback_changes_the_next_row_and_keeps_write_return(
    dialect: str,
) -> None:
    def write(factory: Callable[..., Any]) -> list[str]:
        records: list[str] = []

        class Target:
            def write(self, text: str) -> object:
                records.append(text)
                if len(records) == 1:
                    writer.fieldnames[:] = ["b", "c"]
                    writer.restval = "new"
                    assert writer.writerow({"b": "nested"}) is self
                return self

        target = Target()
        writer = factory(
            target, ["a"], restval="old", extrasaction="ignore", dialect=dialect
        )
        assert writer.writeheader() is target
        assert writer.writerows([{"a": 1}, {"b": 2}, {"c": 3}]) is None
        return records

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


@pytest.mark.parametrize("escapechar", [None, "\\"])
def test_unquoted_dict_writer_resumes_after_a_field_needs_escaping(
    escapechar: str | None,
) -> None:
    def write(factory: Callable[..., Any]) -> tuple[list[str], object]:
        sink = Sink()
        writer = factory(sink, ["a"], quoting=csv.QUOTE_NONE, escapechar=escapechar)
        result = _write_event(
            writer.writerows,
            [{"a": "first"}, {"a": 'comma,quote"slash\\'}, {"a": "last"}],
        )
        assert writer.writerow({"a": "resumed"}) is sink
        return sink.records, result

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


def test_dict_writer_uses_subclass_hooks_and_replaced_writer() -> None:
    def write(base: Any) -> tuple[list[object], list[str]]:
        events: list[object] = []
        sink = Sink()

        class Subclass(base):  # type: ignore[misc]
            def writerow(self, rowdict: Any) -> object:
                events.append(("writerow", rowdict))
                return super().writerow(rowdict)

            def _dict_to_list(self, rowdict: Any) -> Iterator[object]:
                events.append(("_dict_to_list", rowdict))
                return iter(["subclass", *super()._dict_to_list(rowdict)])

        class Replacement:
            def writerow(self, row: Iterator[object]) -> object:
                events.append(("replacement", list(row)))
                return self

            def writerows(self, rows: Iterator[Iterator[object]]) -> object:
                events.append(("replacement many", [list(row) for row in rows]))
                return self

        writer = Subclass(sink, ["a"])
        assert writer.writeheader() is sink
        replacement = Replacement()
        writer.writer = replacement
        assert writer.writerow({"a": 1}) is replacement
        assert writer.writerows([{"a": 2}, {"a": 3}]) is replacement
        return events, sink.records

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


@pytest.mark.parametrize("method", ["writerow", "_dict_to_list"])
def test_dict_writer_binds_replaced_methods_to_the_instance(
    method: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    def write(factory: Callable[..., Any]) -> tuple[str, list[object]]:
        target = io.StringIO()
        calls: list[object] = []

        class Hook:
            def __get__(self, instance: object, owner: type[Any]) -> Callable[..., Any]:
                if instance is None:
                    raise LookupError("descriptor requires a writer instance")

                def handle(row: dict[str, str]) -> object:
                    calls.append(row.copy())
                    if method == "writerow":
                        return target.write(row["a"])
                    return iter([row["a"]])

                return handle

        with monkeypatch.context() as patch:
            patch.setattr(factory, method, Hook())
            writer = factory(target, ["a"])
            calls.extend(
                [
                    _write_event(writer.writerow, {"a": "row"}),
                    _write_event(writer.writeheader),
                    _write_event(writer.writerows, [{"a": "batch"}]),
                ]
            )
        return target.getvalue(), calls

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


@pytest.mark.parametrize(
    "options", [{}, {"quoting": stdlib_csv.QUOTE_ALL}, {"delimiter": "🚀"}]
)
def test_dict_writer_honors_live_converter_code(
    options: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    def changed(self: Any, row: Any) -> list[str]:
        return ["changed"]

    def write(factory: Callable[..., Any]) -> str:
        sink = io.StringIO()
        writer = factory(sink, ["a"], **options)
        convert = writer._dict_to_list.__func__
        writer.writerow({"a": "warm"})
        with monkeypatch.context() as patch:
            patch.setattr(convert, "__code__", changed.__code__)
            writer.writeheader()
            writer.writerow({"a": "single"})

        def rows() -> Iterator[dict[str, str]]:
            yield {"a": "first"}
            with monkeypatch.context() as patch:
                patch.setattr(convert, "__code__", changed.__code__)
                yield {"a": "second"}
            yield {"a": "third"}

        writer.writerows(rows())
        return sink.getvalue()

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


def test_dict_writeheader_honors_live_writerow_code(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def changed(self: Any, row: Any) -> Any:
        return self.writer.writerow(["changed"])

    def write(factory: Any) -> str:
        sink = io.StringIO()
        writer = factory(sink, ["a"])
        with monkeypatch.context() as patch:
            patch.setattr(factory.writerow, "__code__", changed.__code__)
            writer.writeheader()
        return sink.getvalue()

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


def test_dict_writer_counts_distinct_keys_with_duplicate_fieldnames() -> None:
    def write(module: Any) -> tuple[list[object], str]:
        output = io.StringIO()
        writer = module.DictWriter(output, ["a", "a", "b"], restval="missing")
        events = [
            _write_event(writer.writerow, {"b": "B", "a": "A"}),
            _write_event(writer.writerow, {"a": "A", "b": "B", "extra": "X"}),
            _write_event(writer.writerows, [{"b": "B"}, {"a": "A", "extra": "X"}]),
        ]
        return events, output.getvalue()

    assert write(csv) == write(stdlib_csv)


def test_dict_writer_rechecks_settings_after_warming_class(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def write(factory: Any) -> str:
        sink = io.StringIO()
        writer = factory(sink, ["a", "b"])
        row = {"a": "A", "b": "B"}
        writer.writerow(row)
        with monkeypatch.context() as patch:
            patch.setattr(
                factory, "fieldnames", property(lambda _: ["b", "a"]), raising=False
            )
            writer.writerow(row)
            writer.writerows([row])
        writer.writerow(row)
        return sink.getvalue()

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


@pytest.mark.parametrize("calls", ["writeheader", "writerow", "writerows"])
def test_dict_writer_fieldname_iterator_follows_running_python(calls: str) -> None:
    def write(factory: Callable[..., Any]) -> tuple[str, list[object]]:
        fields = iter(["a", "b", "a"])
        target = io.StringIO()
        writer = factory(target, fields, restval="missing", extrasaction="ignore")
        args: tuple[object, ...]
        if calls == "writeheader":
            args = ()
        elif calls == "writerow":
            args = ({"a": 1},)
        else:
            args = ([{"a": 1}, {"b": 2}],)
        events = [
            writer.fieldnames is fields,
            _write_event(getattr(writer, calls), *args),
            _write_event(writer.writerow, {"b": 3}),
            list(fields),
        ]
        return target.getvalue(), events

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


def test_dict_writer_stops_at_first_error_in_writerows() -> None:
    def write(factory: Callable[..., Any]) -> tuple[list[str], object, list[str]]:
        sink = Sink()
        writer = factory(sink, ("a", "b"))
        visited: list[str] = []

        def rows() -> Iterator[dict[str, object]]:
            visited.append("valid")
            yield {"a": 1, "b": "東京"}
            visited.append("invalid")
            yield {"unexpected": None}
            visited.append("unreachable")
            yield {"a": 2, "b": 3}

        event = _write_event(writer.writerows, rows())
        assert writer.writerow({"a": "resumed"}) is sink
        return sink.records, event, visited

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


@pytest.mark.parametrize("quoting", [csv.QUOTE_MINIMAL, csv.QUOTE_ALL])
def test_dict_writer_batch_ends_only_on_projection_stopiteration(quoting: int) -> None:
    class End(dict[str, str]):
        def keys(self) -> Any:
            raise StopIteration("mapping ended")

    class Target:
        def __init__(self) -> None:
            self.records: list[str] = []

        def write(self, text: str) -> int:
            if "stop sink" in text:
                raise StopIteration("sink ended")
            self.records.append(text)
            return len(text)

    def write(factory: Callable[..., Any]) -> tuple[list[str], list[object]]:
        target = Target()
        writer = factory(target, ["a"], quoting=quoting)
        events = [
            _write_event(writer.writerow, End()),
            _write_event(writer.writerows, [{"a": "before"}, End(), {"a": "after"}]),
            _write_event(writer.writerows, [{"a": "stop sink"}]),
            _write_event(writer.writerow, {"a": "resumed"}),
        ]
        return target.records, events

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


def test_dict_writer_handles_reentry_when_an_ignored_value_is_finalized() -> None:
    def write(factory: Callable[..., Any]) -> tuple[list[str], list[list[str]]]:
        sink = Sink()
        writer = factory(sink, ["a"], extrasaction="ignore")
        snapshots: list[list[str]] = []

        class Reenter:
            def __del__(self) -> None:
                snapshots.append(sink.records.copy())
                writer.writerow({"a": "nested"})

        def rows() -> Iterator[dict[str, object]]:
            yield {"a": "outer", "unused": Reenter()}
            yield {"a": "after"}

        writer.writerows(rows())
        return sink.records, snapshots

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


@pytest.mark.parametrize(
    ("dialect", "options"),
    [
        ("excel", {}),
        ("excel-tab", {}),
        ("unix", {}),
        ("excel", {"quoting": csv.QUOTE_NONNUMERIC}),
        ("excel", {"quoting": csv.QUOTE_NONE, "escapechar": "\\"}),
        *(
            ("excel", {"quoting": getattr(stdlib_csv, name)})
            for name in ("QUOTE_NOTNULL", "QUOTE_STRINGS")
            if hasattr(stdlib_csv, name)
        ),
    ],
)
@pytest.mark.parametrize("action", ["raise", "ignore"])
def test_dict_writer_seeded_ragged_rows_match_stdlib(
    dialect: str, options: dict[str, Any], action: Literal["raise", "ignore"]
) -> None:
    rng = random.Random(756)
    fields = ["a", "a", "b", "c", "日本語", ""]
    values = [None, "", "a,b", "a\tb", 'a"b', "a\r\nb", "🚀", 42, False]
    rows = [
        {field: rng.choice(values) for field in fields if rng.randrange(3)}
        for _ in range(120)
    ]
    actual, expected = io.StringIO(), io.StringIO()
    writer = csv.DictWriter(
        actual,
        fields,
        dialect=dialect,
        restval="missing",
        extrasaction=action,
        **options,
    )
    oracle = stdlib_csv.DictWriter(
        expected,
        fields,
        dialect=dialect,
        restval="missing",
        extrasaction=action,
        **options,
    )
    assert writer.writeheader() == oracle.writeheader()
    assert _write_event(writer.writerows, rows) == _write_event(oracle.writerows, rows)
    assert actual.getvalue() == expected.getvalue()


@pytest.mark.parametrize("method", ["writerow", "writerows"])
def test_writer_method_arguments_match_builtin(method: str) -> None:
    actual = getattr(csv.writer(io.StringIO()), method)
    expected = getattr(stdlib_csv.writer(io.StringIO()), method)
    assert _write_event(actual) == _write_event(expected)
    assert _write_event(actual, [], []) == _write_event(expected, [], [])
    assert _write_event(actual, row=[]) == _write_event(expected, row=[])


def test_dict_writer_flushes_before_mapping_can_change_schema() -> None:
    def write(factory: Callable[..., Any]) -> tuple[str, list[str]]:
        output = io.StringIO(newline="")
        names = ["a", "b", "c", "d", "e"]
        row = dict(zip(names, ["A", "B", "C", "D", "E"]))
        writer = factory(output, names)
        seen = []

        class Mapping(dict[str, str]):
            def keys(self) -> Any:
                seen.append(output.getvalue())
                writer.fieldnames = ["e", "d", "c", "b", "a", "later"]
                writer.restval = "updated"
                return super().keys()

        writer.writerows([row] * 4000 + [Mapping(row), row])
        return output.getvalue(), seen

    assert write(csv.DictWriter) == write(stdlib_csv.DictWriter)


@pytest.mark.parametrize("delimiter", [",", "0", "e", "-"])
def test_ordered_dict_writer_preserves_scalar_spelling_and_fallback(
    delimiter: str,
) -> None:
    class FloatWithString(float):
        def __str__(self) -> str:
            return 'override,"'

    names = ["id", "value", "missing", "flag"]
    values = [1e-5, -0.0, float("nan"), 2**100, FloatWithString(7.5)]
    rows = [
        dict(zip(names, [i, value, None, bool(i % 2)]))
        for i, value in enumerate(values)
    ]
    actual, expected = Sink(), Sink()
    writer = csv.DictWriter(actual, names, delimiter=delimiter)
    oracle = stdlib_csv.DictWriter(expected, names, delimiter=delimiter)
    for row in rows:
        assert writer.writerow(row) is actual
        assert oracle.writerow(row) is expected
    writer.writerows(rows)
    oracle.writerows(rows)
    assert actual.records == expected.records
