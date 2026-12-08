from __future__ import annotations

import csv as stdlib_csv
import functools
import importlib.util
import io
import os
import random
import sys
import time
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest

from supacsv import csv
from supacsv.csv import _FastReader


def test_module_surface_and_shared_types() -> None:
    assert set(csv.__all__) == set(stdlib_csv.__all__)
    assert getattr(csv, "__version__") == getattr(stdlib_csv, "__version__")
    assert csv.Error is stdlib_csv.Error
    assert csv.Dialect is stdlib_csv.Dialect
    assert csv.excel is stdlib_csv.excel
    assert csv.excel_tab is stdlib_csv.excel_tab
    assert csv.unix_dialect is stdlib_csv.unix_dialect
    assert csv.Sniffer is stdlib_csv.Sniffer
    assert csv.QUOTE_MINIMAL == stdlib_csv.QUOTE_MINIMAL
    assert csv.QUOTE_ALL == stdlib_csv.QUOTE_ALL
    assert csv.QUOTE_NONNUMERIC == stdlib_csv.QUOTE_NONNUMERIC
    assert csv.QUOTE_NONE == stdlib_csv.QUOTE_NONE
    if sys.version_info >= (3, 12):
        assert csv.QUOTE_STRINGS == getattr(stdlib_csv, "QUOTE_STRINGS")
        assert csv.QUOTE_NOTNULL == getattr(stdlib_csv, "QUOTE_NOTNULL")


@pytest.mark.parametrize(
    "payload",
    [
        "",
        "\n",
        "\r\n",
        "a,b\n",
        "a,b\n1,2\n",
        "a,b\n\nc,d\n",
        "a,b\r\n\r\nc,d\r\n",
        "a,b\r\rc,d\r",
        '""\n',
        'a,"b\nc",d\n1,"2\r\n3",4\n',
        'a,"b""c",d\n',
        'a"b,c\n',
        "\ufeffa,b\n1,2\n",
        "a,b,\n1,2,\n",
        "a,b,c\n1\n1,2,3,4\n",
        "café,日本語,🚀\n1,2,3\n",
        pytest.param(
            "".join(f'{"é" * i},"a,b","",\n' for i in [60, 61, 62, 63, 64, 65, 128]),
            id="delimiters-and-quotes-across-long-fields",
        ),
    ],
)
def test_reader_fast_path_exact_stdlib_parity(payload: str) -> None:
    std_r = stdlib_csv.reader(io.StringIO(payload, newline=""))
    sup_r = csv.reader(io.StringIO(payload, newline=""))
    assert isinstance(sup_r, _FastReader)

    std_rows = list(std_r)
    sup_rows = list(sup_r)
    assert sup_rows == std_rows
    assert sup_r.line_num == std_r.line_num
    assert sup_r.dialect.delimiter == std_r.dialect.delimiter


def test_reader_line_num_advances_as_records_are_yielded() -> None:
    # Split a quoted CRLF at the underlying stream reader's 256 KiB boundary.
    prefix = "x" * (262_144 - 5)
    text = 'a\n"' + prefix + 'x\r\ny",z\r\n\n"q\rr\ns",t\n"open\n'
    expected = stdlib_csv.reader(io.StringIO(text, newline=""))
    actual = csv.reader(io.StringIO(text, newline=""))
    assert isinstance(actual, _FastReader)
    assert actual.line_num == 0
    previous = csv.field_size_limit(2 * len(prefix))
    try:
        for expected_row in expected:
            assert next(actual) == expected_row
            assert actual.line_num == expected.line_num
        with pytest.raises(StopIteration):
            next(actual)
        assert actual.line_num == expected.line_num
    finally:
        csv.field_size_limit(previous)


def _reader_event(reader: Any) -> tuple[int, object]:
    try:
        result = next(reader)
    except Exception as exc:
        result = (type(exc), exc.args)
    return reader.line_num, result


def test_reader_metadata_available_during_source_iteration() -> None:
    def consume(factory: Callable[..., Any]) -> list[tuple[int, str]]:
        observed: list[tuple[int, str]] = []

        class Source(io.StringIO):
            def __next__(self) -> str:  # type: ignore[override]
                observed.append((reader.line_num, reader.dialect.delimiter))
                return super().__next__()

        reader = factory(Source('"one\ntwo",three\n'))
        assert iter(reader) is reader
        assert list(reader) == [["one\ntwo", "three"]]
        return observed

    assert consume(csv.reader) == consume(stdlib_csv.reader)


def test_reader_fast_path_delimiters_and_file(tmp_path: Path) -> None:
    tsv_path = tmp_path / "sample.tsv"
    tsv_path.write_text("col1\tcol2\nalpha\tbeta\n\ngamma\tdelta\n", encoding="utf-8")

    with tsv_path.open("r", encoding="utf-8", newline="") as f_std:
        expected = list(stdlib_csv.reader(f_std, dialect="excel-tab"))
    with tsv_path.open("r", encoding="utf-8", newline="") as f_sup:
        r = csv.reader(f_sup, dialect="excel-tab")
        assert isinstance(r, _FastReader)
        actual = list(r)
    assert actual == expected

    semi = "a;b;c\n1;2;3\n"
    r_semi = csv.reader(io.StringIO(semi), delimiter=";")
    assert isinstance(r_semi, _FastReader)
    assert list(r_semi) == list(stdlib_csv.reader(io.StringIO(semi), delimiter=";"))


def test_reader_fast_path_large_multichunk(tmp_path: Path) -> None:
    # > 300 KB so StreamReader crosses multiple 256 KB chunk boundaries.
    lines = ["id,name,note"]
    for i in range(6000):
        if i % 100 == 0:
            lines.append("")
        lines.append(f'{i},"user_{i}","line1\nline2 ""{i}"""')
    text = "\n".join(lines) + "\n"
    path = tmp_path / "large.csv"
    path.write_text(text, encoding="utf-8")

    with path.open("r", encoding="utf-8", newline="") as f_std:
        std_r = stdlib_csv.reader(f_std)
        expected = list(std_r)
        expected_lines = std_r.line_num

    with path.open("r", encoding="utf-8", newline="") as f_sup:
        sup_r = csv.reader(f_sup)
        assert isinstance(sup_r, _FastReader)
        actual = list(sup_r)
        actual_lines = sup_r.line_num

    assert actual == expected
    assert actual_lines == expected_lines


def test_reader_fallbacks_non_file_and_exotic_dialects() -> None:
    # Plain list of lines (no trailing newlines)
    lines = ["a,b", "1,2", "3,4"]
    assert list(csv.reader(lines)) == list(stdlib_csv.reader(lines))

    # skipinitialspace
    s1 = "a, b, c\n1, 2, 3\n"
    assert list(csv.reader(io.StringIO(s1), skipinitialspace=True)) == list(
        stdlib_csv.reader(io.StringIO(s1), skipinitialspace=True)
    )

    # escapechar
    s2 = r"a,b\,c,d" + "\n"
    assert list(csv.reader(io.StringIO(s2), escapechar="\\")) == list(
        stdlib_csv.reader(io.StringIO(s2), escapechar="\\")
    )

    # QUOTE_NONNUMERIC
    s3 = '"a",1,2.5\n'
    assert list(csv.reader(io.StringIO(s3), quoting=csv.QUOTE_NONNUMERIC)) == list(
        stdlib_csv.reader(io.StringIO(s3), quoting=stdlib_csv.QUOTE_NONNUMERIC)
    )

    # Empty unquoted fields in newer quoting modes have changed across versions.
    s_nullable = ',,"",1,2.5\n'
    for name in ("QUOTE_NOTNULL", "QUOTE_STRINGS"):
        if hasattr(stdlib_csv, name):
            actual = csv.reader(io.StringIO(s_nullable), quoting=getattr(csv, name))
            expected_nullable = stdlib_csv.reader(
                io.StringIO(s_nullable), quoting=getattr(stdlib_csv, name)
            )
            assert list(actual) == list(expected_nullable)

    # Custom quotechar
    s4 = "'a,b',c\n"
    assert list(csv.reader(io.StringIO(s4), quotechar="'")) == list(
        stdlib_csv.reader(io.StringIO(s4), quotechar="'")
    )

    # strict=True raises csv.Error
    bad = '"unclosed\n'
    with pytest.raises(csv.Error):
        list(csv.reader(io.StringIO(bad), strict=True))

    # field_size_limit respected
    prev = csv.field_size_limit(4)
    try:
        with pytest.raises(csv.Error):
            list(csv.reader(io.StringIO("abcdef,1\n")))
    finally:
        csv.field_size_limit(prev)


def test_dict_reader_parity() -> None:
    payload = 'a,b,c\n\n1,2\n3,4,5,6,7\n8,"9\n10",11\n'

    std_dr = stdlib_csv.DictReader(
        io.StringIO(payload), restkey="extra", restval="MISSING"
    )
    sup_dr = csv.DictReader(io.StringIO(payload), restkey="extra", restval="MISSING")
    assert isinstance(sup_dr.reader, _FastReader)

    assert sup_dr.fieldnames == std_dr.fieldnames == ["a", "b", "c"]
    assert sup_dr.line_num == std_dr.line_num == 1

    std_rows = list(std_dr)
    sup_rows = list(sup_dr)
    assert sup_rows == std_rows
    assert sup_dr.line_num == std_dr.line_num

    # Explicit fieldnames
    no_hdr = "1,2\n3,4\n"
    assert list(csv.DictReader(io.StringIO(no_hdr), fieldnames=["x", "y"])) == list(
        stdlib_csv.DictReader(io.StringIO(no_hdr), fieldnames=["x", "y"])
    )


def test_dict_reader_looks_up_fieldnames_after_reading_the_row() -> None:
    class Source(io.StringIO):
        owner: Any

        def __next__(self) -> str:  # type: ignore[override]
            self.owner.fieldnames = ["live"]
            self.owner.restkey = "extra"
            return super().__next__()

    for factory in (stdlib_csv.DictReader, csv.DictReader):
        source = Source("one,two\n")
        source.owner = factory(source, fieldnames=["old"], restkey="stale")
        assert next(source.owner) == {"live": "one", "extra": ["two"]}


def test_dict_reader_hash_callbacks_and_trailing_blank_lines() -> None:
    class Key:
        owner: Any

        def __hash__(self) -> int:
            assert self.owner.line_num == 2
            self.owner.fieldnames = ["new"]
            self.owner.restkey = "extra"
            return 41

    for factory in (stdlib_csv.DictReader, csv.DictReader):
        key = Key()
        reader = factory(io.StringIO("\na,b,c\n\n\n"), fieldnames=[key, "other"])
        key.owner = reader
        assert list(next(reader).values()) == ["a", "b", ["b", "c"]]
        with pytest.raises(StopIteration):
            next(reader)
        assert reader.line_num == 3


def test_dict_reader_respects_fieldnames_property_on_a_subclass() -> None:
    class Renamed(csv.DictReader):
        def __getattribute__(self, name: str) -> Any:
            value = super().__getattribute__(name)
            return ["renamed"] if name == "fieldnames" else value

    assert list(Renamed(io.StringIO("header\nvalue\n"))) == [{"renamed": "value"}]


def test_writer_and_dict_writer_parity() -> None:
    rows: list[list[Any]] = [
        [],
        [""],
        ["a", "b", "c"],
        [True, False, None, 42, 3.14],
        ["a,b", 'a"b', "a\nb"],
    ]
    buf_std = io.StringIO()
    buf_sup = io.StringIO()
    w_std = stdlib_csv.writer(buf_std)
    w_sup = csv.writer(buf_sup)
    for r in rows:
        assert w_sup.writerow(r) == w_std.writerow(r)
    assert buf_sup.getvalue() == buf_std.getvalue()

    # DictWriter
    dict_rows: list[dict[str, Any]] = [
        {"a": 1, "b": "hello, world"},
        {"a": True},
    ]
    d_std = io.StringIO()
    d_sup = io.StringIO()
    dw_std = stdlib_csv.DictWriter(d_std, fieldnames=["a", "b"], restval="N/A")
    dw_sup = csv.DictWriter(d_sup, fieldnames=["a", "b"], restval="N/A")
    dw_std.writeheader()
    dw_sup.writeheader()
    dw_std.writerows(dict_rows)
    dw_sup.writerows(dict_rows)
    assert d_sup.getvalue() == d_std.getvalue()

    with pytest.raises(ValueError):
        dw_sup.writerow({"a": 1, "b": 2, "unexpected": 3})


def test_dialect_registry_and_sniffer() -> None:
    name = "supacsv_test_pipe_dialect"
    csv.register_dialect(name, delimiter="|")
    try:
        assert name in csv.list_dialects()
        assert csv.get_dialect(name).delimiter == "|"
        assert list(csv.reader(io.StringIO("a|b\n1|2\n"), dialect=name)) == [
            ["a", "b"],
            ["1", "2"],
        ]
    finally:
        csv.unregister_dialect(name)

    sample = "name;age;city\nAlice;30;NYC\nBob;25;SF\n"
    dialect = csv.Sniffer().sniff(sample)
    assert dialect.delimiter == ";"
    assert csv.Sniffer().has_header(sample) is True


def test_reader_nul_error_and_resume_follow_physical_input_lines() -> None:
    text = 'first,row\n"opened\nN\x00x\nend",y\nafter,z\n'

    def consume(reader: Any) -> list[tuple[object, int]]:
        seen: list[tuple[object, int]] = []
        while True:
            try:
                result = next(reader)
            except stdlib_csv.Error as exc:
                result = str(exc)
            except StopIteration:
                return seen
            seen.append((result, reader.line_num))

    for newline in ("", "\n") if sys.version_info < (3, 11) else ("",):
        file_text = text if not newline else text.replace("\n", "\r")
        expected = stdlib_csv.reader(io.StringIO(file_text, newline=newline))
        actual = csv.reader(io.StringIO(file_text, newline=newline))
        assert consume(actual) == consume(expected)


def test_dict_reader_uses_current_field_objects_and_shares_raw_cursor() -> None:
    for factory in (stdlib_csv.DictReader, csv.DictReader):
        reader = factory(io.StringIO("a,b,c,d,e,long_name\n" + "1,2,3,4,5,6\n" * 5))
        first = next(reader)
        fields = reader.fieldnames
        assert isinstance(fields, list)
        replacement = "".join(["long", "_name"])
        assert fields[-1] == replacement and fields[-1] is not replacement
        fields[-1] = replacement
        assert next(reader.reader) == ["1", "2", "3", "4", "5", "6"]
        second = next(reader)
        assert list(second)[-1] is replacement
        fields[0] = replacement
        assert next(reader) == {
            replacement: "6",
            "b": "2",
            "c": "3",
            "d": "4",
            "e": "5",
        }
        assert first == {
            "a": "1",
            "b": "2",
            "c": "3",
            "d": "4",
            "e": "5",
            "long_name": "6",
        }


def test_large_reader_blocks_preserve_lines_during_reads_and_at_eof() -> None:
    row = 'k,"' + "x" * 211 + '""quoted""\r\nnext"\r\n\r\n'
    crossed = 'start,ok\n\n\nx,"' + "x" * 22000 + "\n" + "y" * 14000 + '"\n'
    payload = crossed + row * 3400 + 'last,"open\r\nend\r\n'
    actual = csv.reader(io.StringIO(payload, newline=""))
    reference = stdlib_csv.reader(io.StringIO(payload, newline=""))
    for expected in reference:
        assert next(actual) == expected
        assert getattr(actual, "line_num") == reference.line_num
    assert _reader_event(actual) == _reader_event(reference)


def test_reader_replays_partial_quoted_block_after_blank_records() -> None:
    # A long multiline record after blank records must preserve all line nums.
    block = 'a,"' + "x" * 380 + '"\r\n'
    prefix = block * 380 + "\n\r\n"
    payload = prefix + 'z,"open\r\n' + "v" * 130_000 + '""end",tail\r\n'

    expected = stdlib_csv.reader(io.StringIO(payload, newline=""))
    actual = csv.reader(io.StringIO(payload, newline=""))
    for row in expected:
        assert next(actual) == row
        assert getattr(actual, "line_num") == expected.line_num
    assert _reader_event(actual) == _reader_event(expected)


@pytest.mark.parametrize("codepoint", ["x", "é", "界", "🚀", "\ud800"])
def test_reader_default_field_limit_counts_code_points(codepoint: str) -> None:
    limit = 131_072
    previous = csv.field_size_limit(limit)
    try:
        field = codepoint * limit
        text = f"{field},exact\n{field}{codepoint},overflow\nafter,ok\n"
        actual = csv.reader(io.StringIO(text, newline=""))
        expected = stdlib_csv.reader(io.StringIO(text, newline=""))
        assert _reader_event(actual) == _reader_event(expected) == (1, [field, "exact"])
        event = (2, (stdlib_csv.Error, (f"field larger than field limit ({limit})",)))
        assert _reader_event(actual) == _reader_event(expected) == event
        assert _reader_event(actual) == _reader_event(expected) == (3, ["after", "ok"])
        assert _reader_event(actual) == _reader_event(expected)
    finally:
        csv.field_size_limit(previous)


def test_reader_checks_live_field_limit_and_resumes_after_multiline_error() -> None:
    text = 'first,ok\n"éé\r\n🚀🚀🚀\nend",rest\n"",\n,\nlast,ok\n'
    previous = csv.field_size_limit(131_072)
    try:
        actual = csv.reader(io.StringIO(text, newline=""))
        expected = stdlib_csv.reader(io.StringIO(text, newline=""))
        assert _reader_event(actual) == _reader_event(expected)
        for limit, line_num in [(5, 3), (99, 4), (0, 5), (-1, 6), (4, 7), (4, 7)]:
            csv.field_size_limit(limit)
            assert _reader_event(actual) == _reader_event(expected)
            assert getattr(actual, "line_num") == line_num
    finally:
        csv.field_size_limit(previous)


def test_readers_share_changes_to_field_limit_with_stdlib() -> None:
    def consume(factory: Callable[..., Any]) -> list[tuple[int, object]]:
        previous = stdlib_csv.field_size_limit(1)
        try:
            reader = factory(["x", "long", "🚀é", '"🚀""é"', "🚀"])
            results = [_reader_event(reader)]
            for limit in [4, 2, 2, 1]:
                csv.field_size_limit(limit)
                results.append(_reader_event(reader))
            return results
        finally:
            stdlib_csv.field_size_limit(previous)

    assert consume(csv.reader) == consume(stdlib_csv.reader)


@pytest.mark.parametrize("source_type", [list, tuple, iter])
def test_reader_resumes_at_iterator_item_boundaries_after_errors(
    source_type: Callable[..., Any],
) -> None:
    items = [
        "first,row",
        "",
        '"open',
        123,
        "after,wrong-type",
        type("é" * 205, (), {})(),
        "after,long-type-name",
        "record\nwith-suffix",
        "after,newline",
        '"over',
        "é🚀é🚀é",
        "after,overflow",
        "nul\x00,x",
        "last,row",
    ]
    previous = csv.field_size_limit(131_072)
    try:
        actual = csv.reader(source_type(items))
        expected = stdlib_csv.reader(source_type(items))
        for index in range(len(items)):
            csv.field_size_limit(8 if index == 8 else 131_072)
            assert _reader_event(actual) == _reader_event(expected)
    finally:
        csv.field_size_limit(previous)


def test_list_reader_observes_edits_and_appends_between_records() -> None:
    def consume(factory: Callable[..., Any]) -> list[tuple[int, object]]:
        source = ["one,two", "stale,row"]
        reader = factory(source)
        first = _reader_event(reader)
        source[1] = '"new'
        source.extend(['data",three', "later,row"])
        return [first, *(_reader_event(reader) for _ in range(3))]

    assert consume(csv.reader) == consume(stdlib_csv.reader)


@pytest.mark.parametrize("newline", ["", None, "\n", "\r", "\r\n"])
@pytest.mark.parametrize("source_kind", ["StringIO", "TextIOWrapper", "file"])
@pytest.mark.parametrize("prebuffered", [False, True])
def test_reader_shares_text_cursor_and_newline_state(
    newline: str | None, source_kind: str, prebuffered: bool, tmp_path: Path
) -> None:
    payload = 'skip,me\r\nfirst,é\r\n"two\n🚀",here\rthird,ok\nfourth,ok\r\n'
    file = tmp_path / "cursor.csv"
    file.write_bytes(payload.encode())

    def consume(factory: Callable[..., Any]) -> list[object]:
        if source_kind == "file":
            source: io.TextIOBase = file.open("r", encoding="utf-8", newline=newline)
        elif source_kind == "StringIO":
            source = io.StringIO(payload, newline=newline)
        else:
            source = io.TextIOWrapper(
                io.BytesIO(payload.encode()), encoding="utf-8", newline=newline
            )
        with source:
            if prebuffered:
                source.readline()
            start = source.tell()
            reader = factory(source)
            results: list[object] = [_reader_event(reader), source.newlines]
            try:
                results.append(source.tell())
            except OSError as exc:
                results.append((type(exc), exc.args))
            results.extend([source.readline(), _reader_event(reader), source.newlines])
            source.seek(start)
            results.extend([_reader_event(reader), source.read()])
            results.extend([_reader_event(reader), source.tell()])
            return results

    assert consume(csv.reader) == consume(stdlib_csv.reader)


@pytest.mark.parametrize(
    ("encoding", "errors", "payload"),
    [
        ("utf-8", "strict", b"\xef\xbb\xbfa,b\r\n1,2\r\n"),
        ("utf-8-sig", "strict", b"\xef\xbb\xbfa,b\r\n1,2\r\n"),
        ("utf-16", "strict", "a,b\r\né,🚀\r\n".encode("utf-16")),
        ("latin-1", "strict", b"a,b\r\n\xff,ok\r\n"),
        ("utf-8", "strict", b"a,b\r\ninvalid,\xff\r\n"),
        ("utf-8", "surrogateescape", b"a,b\r\ninvalid,\xff\r\n"),
        ("utf-8", "replace", b"a,b\r\ninvalid,\xff\r\n"),
    ],
)
def test_reader_uses_source_decoder(encoding: str, errors: str, payload: bytes) -> None:
    def consume(factory: Callable[..., Any]) -> list[tuple[int, object]]:
        with io.TextIOWrapper(
            io.BytesIO(payload), encoding=encoding, errors=errors, newline=""
        ) as source:
            reader = factory(source)
            return [_reader_event(reader) for _ in range(3)]

    assert consume(csv.reader) == consume(stdlib_csv.reader)


def test_reader_accepts_nonseekable_text_stream() -> None:
    class Pipe(io.BytesIO):
        def seekable(self) -> bool:
            return False

        def seek(self, pos: int, whence: int = 0) -> int:
            raise io.UnsupportedOperation("seek")

    data = '"a\nb",c\r\n日本語,🚀\r\n'.encode()

    def consume(factory: Callable[..., Any]) -> list[list[str]]:
        with io.TextIOWrapper(Pipe(data), encoding="utf-8", newline="") as source:
            return list(factory(source))

    assert consume(csv.reader) == consume(stdlib_csv.reader)


def test_text_buffer_callbacks_can_change_field_limit_and_observe_iteration() -> None:
    def consume(factory: Callable[..., Any]) -> tuple[list[object], list[object]]:
        calls: list[object] = []

        class CallbackBuffer(io.BytesIO):
            @property
            def closed(self) -> bool:
                calls.append("closed")
                return super().closed

            def read1(self, size: int | None = -1) -> bytes:
                calls.append(("read1", size))
                stdlib_csv.field_size_limit(3)
                return super().read1(size)

        previous = stdlib_csv.field_size_limit(131_072)
        try:
            buffer = CallbackBuffer(b"overflow,ok\r\nx,y\n")
            with io.TextIOWrapper(buffer, encoding="utf-8", newline="") as source:
                calls.clear()
                reader = factory(source)
                observed: list[object] = [calls.copy(), _reader_event(reader)]
                stdlib_csv.field_size_limit(131_072)
                observed.extend([_reader_event(reader), _reader_event(reader)])
                return calls.copy(), observed
        finally:
            stdlib_csv.field_size_limit(previous)

    assert consume(csv.reader) == consume(stdlib_csv.reader)


def test_reader_reenters_multiline_record_after_late_disk_buffer_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "callback.csv"
    path.write_bytes(b"pre,offset\n")

    def consume(factory: Callable[..., Any]) -> list[object]:
        with path.open(encoding="utf-8", newline="") as source:
            setattr(source, "_CHUNK_SIZE", 1)
            reader = factory(source)
            observed: list[object] = [_reader_event(reader)]
            chunks = iter([b'left,"prefix\n', b'suffix",right\n'])
            calls = 0

            def read1(size: int) -> bytes:
                nonlocal calls
                calls += 1
                if calls == 2:
                    observed.append(("nested", _reader_event(reader)))
                return next(chunks, b"")

            with monkeypatch.context() as patch:
                patch.setattr(source.buffer, "read1", read1)
                for _ in range(3):
                    event = _reader_event(reader)
                    observed.append(event)
            assert any(
                isinstance(item, tuple) and item[0] == "nested" for item in observed
            )
            return observed

    assert consume(csv.reader) == consume(stdlib_csv.reader)


def test_reader_seeded_malformed_text_and_iterable_items() -> None:
    rng = random.Random(509)
    for _ in range(140):
        delimiter = rng.choice([",", "\t", ";", "\x00", "🚀"])
        alphabet = f'ab{delimiter}"\r\n\x00é界🚀\udfff'
        items = [
            "".join(rng.choices(alphabet, k=rng.randrange(40)))
            for _ in range(rng.randrange(12))
        ]
        text = "".join(items)
        newline = rng.choice(["", None, "\n", "\r", "\r\n"])
        sources: list[tuple[Iterable[str], Iterable[str]]] = [
            (io.StringIO(text, newline=newline), io.StringIO(text, newline=newline)),
            (items, items),
        ]
        for source, oracle in sources:
            try:
                expected = stdlib_csv.reader(oracle, delimiter=delimiter)
            except (TypeError, ValueError) as exc:
                with pytest.raises(type(exc)) as actual_error:
                    csv.reader(source, delimiter=delimiter)
                assert actual_error.value.args == exc.args
                continue
            actual = csv.reader(source, delimiter=delimiter)
            while True:
                event = _reader_event(expected)
                assert _reader_event(actual) == event, (delimiter, newline, items)
                if event[1] == (StopIteration, ()):
                    break


def test_dict_reader_observes_fieldnames_and_raw_reader_replacements() -> None:
    payload = "a,b,c,d,e,f\n\n1,,3,4,5,6,7\nraw,skip\nh,h,x\n\np,q\n\nr,s,t,u\n\n"

    def consume(factory: Callable[..., Any]) -> list[object]:
        fields = ["a", "b", "c", "d", "e", "f"]
        reader = factory(
            io.StringIO(payload, newline=""),
            fieldnames=fields,
            restkey="a",
            restval=["missing"],
        )
        observed: list[object] = [reader.fieldnames is fields, _reader_event(reader)]
        fields[1] = "a"
        observed.extend([_reader_event(reader), _reader_event(reader.reader)])
        observed.append(reader.line_num)
        reader.fieldnames = None
        observed.extend([_reader_event(reader), reader.fieldnames, reader.line_num])
        fields_tuple = ("replacement",)
        reader.fieldnames = fields_tuple
        reader.restkey = None
        observed.extend([reader.fieldnames is fields_tuple, _reader_event(reader)])
        observed.extend([_reader_event(reader), reader.reader.line_num])
        replacement = stdlib_csv.reader(["new,source", "after,swap"])
        reader.reader = replacement
        observed.extend([reader.reader is replacement, _reader_event(reader)])
        observed.extend([_reader_event(reader.reader), reader.line_num])
        return observed

    assert consume(csv.DictReader) == consume(stdlib_csv.DictReader)


@pytest.mark.parametrize("assign_after_construction", [False, True])
def test_dict_reader_fieldname_iterators_follow_running_python(
    assign_after_construction: bool,
) -> None:
    def consume(factory: Callable[..., Any]) -> list[object]:
        fields = iter(["a", "b", "c"])
        if assign_after_construction:
            reader = factory(io.StringIO("one,two\nthree,four\n"))
            reader.fieldnames = fields
        else:
            reader = factory(io.StringIO("one,two\nthree,four\n"), fieldnames=fields)
        return [
            reader.fieldnames is fields,
            _reader_event(reader),
            _reader_event(reader),
            list(fields),
        ]

    assert consume(csv.DictReader) == consume(stdlib_csv.DictReader)


def test_dict_reader_uses_dynamic_fieldnames_for_each_property_access() -> None:
    def consume(base: Any) -> list[object]:
        observed: list[object] = []

        class Dynamic(base):  # type: ignore[misc]
            @property
            def fieldnames(self) -> list[str] | None:
                observed.append(self.line_num)
                value = super().fieldnames
                return None if value is None else [*value, "generated"]

        reader = Dynamic(io.StringIO("header,other\n\nleft\nright,value,tail\n"))
        for _ in range(3):
            observed.append(_reader_event(reader))
        return observed

    assert consume(csv.DictReader) == consume(stdlib_csv.DictReader)


@pytest.mark.parametrize("mode", ["decorated", "code"])
def test_dictionary_methods_installed_before_import(
    mode: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    original = vars(stdlib_csv.DictReader)["fieldnames"]
    converter = vars(stdlib_csv.DictWriter)["_dict_to_list"]

    @functools.wraps(original.fget)
    def fieldnames(self: Any) -> list[str]:
        return ["changed"]

    @functools.wraps(converter)
    def _dict_to_list(self: Any, row: Any) -> list[str]:
        return ["changed"]

    if mode == "decorated":
        monkeypatch.setattr(stdlib_csv.DictReader, "fieldnames", property(fieldnames))
        monkeypatch.setattr(stdlib_csv.DictWriter, "_dict_to_list", _dict_to_list)
    else:
        monkeypatch.setattr(original.fget, "__code__", getattr(fieldnames, "__code__"))
        monkeypatch.setattr(converter, "__code__", getattr(_dict_to_list, "__code__"))

    # Execute a fresh copy so the rest of the suite keeps its original module.
    spec = importlib.util.spec_from_file_location("supacsv._test_csv", csv.__file__)
    assert spec and spec.loader
    fresh = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fresh)
    rows = ["one", "two", "three"]
    assert (
        list(fresh.DictReader(rows, ["original"]))
        == list(stdlib_csv.DictReader(rows, ["original"]))
        == [{"changed": value} for value in rows]
    )
    for factory in (fresh.DictWriter, stdlib_csv.DictWriter):
        sink = io.StringIO()
        writer = factory(sink, ["a"])
        writer.writeheader()
        writer.writerow({"a": "single"})
        writer.writerows([{"a": "batch"}])
        assert sink.getvalue() == "changed\r\n" * 3


def test_dict_reader_observes_replaced_getter_code(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def replacement(self: Any) -> list[str]:
        self.line_num = self.reader.line_num
        return ["changed"]

    expected = stdlib_csv.DictReader(["header", "one", "two", "three", "four"])
    actual = csv.DictReader(["header", "one", "two", "three", "four"])
    for _ in range(2):
        assert next(actual) == next(expected)
    getter = vars(stdlib_csv.DictReader)["fieldnames"].fget
    with monkeypatch.context() as patch:
        patch.setattr(getter, "__code__", replacement.__code__)
        assert next(actual) == next(expected) == {"changed": "three"}
        assert actual.line_num == expected.line_num
    assert next(actual) == next(expected) == {"header": "four"}


@pytest.mark.parametrize("on_base", [False, True])
def test_dict_reader_observes_live_class_fieldnames_descriptor(
    on_base: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    def consume(factory: Callable[..., Any]) -> list[object]:
        reader = factory(io.StringIO("a,b\n1,2\n3,4\n5,6\n7,8\n"))
        observed: list[object] = [_reader_event(reader)]
        cls = stdlib_csv.DictReader if on_base else factory
        original = getattr(cls, "fieldnames")

        def fieldnames(instance: Any) -> list[str]:
            observed.append(instance.line_num)
            names = original.__get__(instance, type(instance))
            return [f"renamed_{name}" for name in names]

        with monkeypatch.context() as patch:
            patch.setattr(cls, "fieldnames", property(fieldnames, original.fset))
            observed.append(_reader_event(reader))
            observed.append(_reader_event(reader))
        observed.append(_reader_event(reader))
        return observed

    assert consume(csv.DictReader) == consume(stdlib_csv.DictReader)


def test_dict_reader_observes_instance_key_equality() -> None:
    def consume(factory: Callable[..., Any]) -> Any:
        reader = factory(["h", "1", "2", "3"])
        next(reader)
        next(reader)
        names = reader.fieldnames
        calls = 0

        class WatchedName(str):
            __hash__ = str.__hash__

            def __eq__(self, other: object) -> bool:
                nonlocal calls
                if other == "_fieldnames":
                    calls += 1
                    if calls == 2:
                        names[0] = "changed"
                return super().__eq__(other)

        attrs = vars(reader).copy()
        attrs[WatchedName("_fieldnames")] = attrs.pop("_fieldnames")
        reader.__dict__ = attrs
        return next(reader)

    expected = consume(stdlib_csv.DictReader)
    assert consume(csv.DictReader) == expected
    if sys.platform != "emscripten":
        assert expected == {"changed": "3"}


@pytest.mark.skipif(
    sys.platform == "emscripten",
    reason="Pyodide/Emscripten does not support spawning OS threads",
)
def test_dict_reader_observes_line_num_setter_installed_during_read(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def consume(factory: Any) -> Any:
        read_fd, write_fd = os.pipe()
        with (
            open(read_fd, encoding="ascii", newline="") as source,
            ThreadPoolExecutor(max_workers=1) as pool,
            open(write_fd, "wb", buffering=0) as pipe,
        ):
            pipe.write(b'h\n1\n2\n"start\n')
            reader = factory(source)
            assert next(reader) == {"h": "1"}
            assert next(reader) == {"h": "2"}
            pending = pool.submit(next, reader)
            deadline = time.monotonic() + 5
            while reader.reader.line_num != 4 and time.monotonic() < deadline:
                time.sleep(0.001)
            assert reader.reader.line_num == 4

            def set_line_num(instance: Any, value: int) -> None:
                vars(instance)["line_num"] = value
                instance.fieldnames = ["changed"]

            with monkeypatch.context() as patch:
                descriptor = property(lambda s: vars(s)["line_num"], set_line_num)
                patch.setattr(factory, "line_num", descriptor, raising=False)
                pipe.write(b'end"\n')
                return pending.result(timeout=5), reader.line_num

    assert (
        consume(csv.DictReader)
        == consume(stdlib_csv.DictReader)
        == (
            {"changed": "start\nend"},
            5,
        )
    )


def test_dict_reader_reads_restval_for_each_missing_field_at_current_line(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def consume(factory: Callable[..., Any]) -> tuple[int, object]:
        reader = factory(["a,b,c", "1,2,3", "4"])
        assert next(reader) == {"a": "1", "b": "2", "c": "3"}
        counter = iter(range(2))
        with monkeypatch.context() as patch:
            patch.setattr(
                factory,
                "restval",
                property(lambda instance: (instance.line_num, next(counter))),
                raising=False,
            )
            return _reader_event(reader)

    expected = (3, {"a": "4", "b": (3, 0), "c": (3, 1)})
    assert consume(csv.DictReader) == consume(stdlib_csv.DictReader) == expected


def test_dict_reader_seeded_ragged_rows_duplicate_headers_and_blank_headers() -> None:
    rng = random.Random(865)
    values = ["", "a", ",", '"', "\r", "\n", "é", "東京", "🚀"]
    for _ in range(80):
        header = rng.choices(["a", "b", "", "東京"], k=rng.randrange(10))
        rows = [rng.choices(values, k=rng.randrange(11)) for _ in range(12)]
        target = io.StringIO(newline="")
        stdlib_csv.writer(target).writerows([header, *rows])
        dialect = "excel" if rng.randrange(2) else stdlib_csv.excel
        restkey = rng.choice([None, "a", "trailing"])
        restval = rng.choice([None, "missing"])
        payload = target.getvalue()
        expected = stdlib_csv.DictReader(
            io.StringIO(payload, newline=""),
            dialect=dialect,
            restkey=restkey,
            restval=restval,
        )
        actual = csv.DictReader(
            io.StringIO(payload, newline=""),
            dialect=dialect,
            restkey=restkey,
            restval=restval,
        )
        assert actual.dialect is expected.dialect
        for _ in range(14):
            assert _reader_event(actual) == _reader_event(expected), (header, rows)
        assert actual.fieldnames == expected.fieldnames
