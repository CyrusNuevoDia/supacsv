#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pillow", "numpy"]
# ///
"""Render 60fps bouncing-ball benchmark race videos from supacsv benchmark CSVs.

Usage:
    uv run scripts/render-bouncy-balls.py
    uv run scripts/render-bouncy-balls.py --speed 0.2 --duration 12 --zip
    uv run scripts/render-bouncy-balls.py --only bun-parse python-encode
"""

from __future__ import annotations

import argparse
import csv
import math
import os
import subprocess
import zipfile
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

REPO_ROOT = Path(__file__).resolve().parent.parent
W = 1080
FPS = 60


def find_font(candidates: list[str]) -> str:
    for p in candidates:
        expanded = os.path.expanduser(p)
        if os.path.exists(expanded):
            return expanded
    raise FileNotFoundError(f"No monospace font found in: {candidates}")


FONT_BOLD = find_font([
    "~/Library/Fonts/BerkeleyMono-Bold.otf",
    "/System/Library/Fonts/SFNSMono.ttf",
    "/System/Library/Fonts/Menlo.ttc",
])
FONT_REG = find_font([
    "~/Library/Fonts/BerkeleyMono-Regular.otf",
    "/System/Library/Fonts/SFNSMono.ttf",
    "/System/Library/Fonts/Menlo.ttc",
])

DARK_PILL = (66, 66, 66)
LIGHT_TEXT = (238, 238, 238)


@dataclass(frozen=True)
class LibStyle:
    name: str
    ball_rgb: tuple[int, int, int]
    icon: str
    pill_rgb: tuple[int, int, int] = DARK_PILL
    text_rgb: tuple[int, int, int] = LIGHT_TEXT
    bold: bool = False


STYLES: dict[str, LibStyle] = {
    "supacsv": LibStyle("supacsv", (37, 99, 235), "supacsv", (23, 46, 110), (255, 255, 255), True),
    "d3-dsv": LibStyle("d3-dsv", (249, 115, 22), "d3"),
    "PapaParse": LibStyle("PapaParse", (16, 185, 129), "papa"),
    "PapaParse (main)": LibStyle("PapaParse (main)", (16, 185, 129), "papa"),
    "PapaParse (worker)": LibStyle("PapaParse (worker)", (5, 150, 105), "papa"),
    "nodejs-polars": LibStyle("polars DataFrame", (99, 102, 241), "polars"),
    "nodejs-polars (encode)": LibStyle("nodejs-polars", (99, 102, 241), "polars"),
    "nodejs-polars (toRecords)": LibStyle("polars toRecords", (168, 85, 247), "polars"),
    "polars": LibStyle("polars", (124, 58, 237), "polars"),
    "csv-parser": LibStyle("csv-parser", (234, 179, 8), "csv_parser"),
    "neat-csv": LibStyle("neat-csv", (236, 72, 153), "neat"),
    "csv": LibStyle("csv", (20, 184, 166), "csv_js"),
    "@std/csv": LibStyle("@std/csv", (24, 24, 27), "deno"),
    "fast-csv": LibStyle("fast-csv", (220, 38, 38), "fast_csv"),
    "pyarrow": LibStyle("pyarrow", (14, 165, 233), "pyarrow"),
    "stdlib csv": LibStyle("stdlib csv", (234, 179, 8), "stdlib_csv"),
    "pandas": LibStyle("pandas", (236, 72, 153), "pandas"),
}


@dataclass(frozen=True)
class Row:
    label: str
    ms: float
    style: LibStyle


@dataclass(frozen=True)
class Spec:
    slug: str
    title: str
    subtitle: str
    footer1: str
    footer2: str
    rows: list[Row]


def fmt_ms(ms: float) -> str:
    if ms < 10.0:
        return f"{ms:.2f}ms"
    if ms < 1000.0:
        return f"{ms:.1f}ms"
    return f"{ms / 1000.0:.2f}s"


def avg_rows(buckets: dict[str, list[float]]) -> list[Row]:
    out = []
    for key, vals in sorted(buckets.items(), key=lambda kv: sum(kv[1]) / len(kv[1])):
        avg = sum(vals) / len(vals)
        st = STYLES[key]
        out.append(Row(f"{st.name} ({fmt_ms(avg)})", avg, st))
    return out


def load_ts(csv_path: Path, runtime: str, op: str) -> tuple[list[Row], int]:
    with open(csv_path) as f:
        records = list(csv.DictReader(f))
    ms_col = "p50_ms" if "p50_ms" in records[0] else "wall_ms"
    buckets: dict[str, list[float]] = defaultdict(list)
    datasets: set[str] = set()
    for r in records:
        if r["operation"] != op or r["header"] != "true":
            continue
        if op == "parse" and r["cast"] != "false":
            continue
        datasets.add(r["dataset"])
        p = r["parser"]
        if runtime == "chrome" and p.startswith("supacsv/client"):
            p = "supacsv"
        elif op == "bytes" and p == "nodejs-polars":
            p = "nodejs-polars (encode)"
        buckets[p].append(float(r[ms_col]))
    return avg_rows(buckets), len(datasets)


def load_py(csv_path: Path, mode: str) -> tuple[list[Row], int]:
    with open(csv_path) as f:
        records = list(csv.DictReader(f))
    buckets: dict[str, list[float]] = defaultdict(list)
    datasets: set[str] = set()
    for r in records:
        if r["mode"] != mode:
            continue
        datasets.add(r["dataset"])
        buckets[r["library"]].append(float(r["median_ms"]))
    return avg_rows(buckets), len(datasets)


def build_specs(speed: float) -> list[Spec]:
    speed_txt = "1× real-time" if abs(speed - 1.0) < 1e-6 else f"{speed:g}× speed"
    specs: list[Spec] = []

    ts_runtimes = [
        ("bun", "Bun", "Bun 1.4.5", REPO_ROOT / "ts/benchmarks/bun.csv", "p50"),
        ("node", "Node", "Node v26.14.0", REPO_ROOT / "ts/benchmarks/node.csv", "p50"),
        ("chrome", "Chrome", "Chrome 158", REPO_ROOT / "ts/benchmarks/chrome.csv", "median wall"),
        ("workerd", "workerd", "Cloudflare workerd 2026-12", REPO_ROOT / "ts/benchmarks/workerd.csv", "p50"),
    ]
    for slug, short, full, path, stat in ts_runtimes:
        p_rows, p_n = load_ts(path, slug, "parse")
        p_note = "row-oriented object parsing (header: true, cast: false)"
        if slug == "chrome":
            p_note += " · auto Web Workers for supacsv"
        specs.append(Spec(
            slug=f"{slug}-parse",
            title=f"CSV Parsing ({short})",
            subtitle=f"avg across all {p_n} datasets · row-oriented · {speed_txt}",
            footer1=f"1 wall-to-wall crossing = 1 avg parse ({stat}) · {full} · Apple M3 Max",
            footer2=p_note,
            rows=p_rows,
        ))
        e_rows, e_n = load_ts(path, slug, "bytes")
        specs.append(Spec(
            slug=f"{slug}-encode",
            title=f"CSV Encoding ({short})",
            subtitle=f"avg across all {e_n} datasets · UTF-8 bytes · {speed_txt}",
            footer1=f"1 wall-to-wall crossing = 1 avg encode ({stat}) · {full} · Apple M3 Max",
            footer2="row-oriented UTF-8 byte encoding (header: true)",
            rows=e_rows,
        ))

    py_runtimes = [
        ("python", "Python", "CPython 3.15.2", REPO_ROOT / "py/benchmarks/cpython.csv"),
        ("pyodide", "Pyodide", "Pyodide WASM SIMD128", REPO_ROOT / "py/benchmarks/pyodide.csv"),
    ]
    for slug, short, full, path in py_runtimes:
        p_rows, p_n = load_py(path, "dict_reader")
        specs.append(Spec(
            slug=f"{slug}-parse",
            title=f"CSV Parsing ({short})",
            subtitle=f"avg across all {p_n} datasets · row dicts · {speed_txt}",
            footer1=f"1 wall-to-wall crossing = 1 avg parse (median) · {full} · Apple M3 Max",
            footer2="row-oriented dict parsing (materialized Python dicts)",
            rows=p_rows,
        ))
        e_rows, e_n = load_py(path, "write_dicts")
        specs.append(Spec(
            slug=f"{slug}-encode",
            title=f"CSV Encoding ({short})",
            subtitle=f"avg across all {e_n} datasets · row dicts · {speed_txt}",
            footer1=f"1 wall-to-wall crossing = 1 avg encode (median) · {full} · Apple M3 Max",
            footer2="row-oriented dict encoding (dumps / DictWriter)",
            rows=e_rows,
        ))

    return specs


TEXT_ICONS: dict[str, tuple[tuple[int, int, int], str, tuple[int, int, int], float]] = {
    "d3": ((249, 115, 22), "D3", (255, 255, 255), 0.48),
    "papa": ((16, 185, 129), "PP", (255, 255, 255), 0.45),
    "csv_parser": ((234, 179, 8), "{,}", (30, 30, 30), 0.38),
    "neat": ((236, 72, 153), "NC", (255, 255, 255), 0.44),
    "csv_js": ((20, 184, 166), "csv", (255, 255, 255), 0.36),
    "fast_csv": ((220, 38, 38), "FC", (255, 255, 255), 0.44),
}


def draw_icon(kind: str, size: int) -> Image.Image:
    ss = 4
    S = size * ss
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    r = int(S * 0.22)

    def box(rgb: tuple[int, int, int]) -> None:
        d.rounded_rectangle([2, 2, S - 3, S - 3], radius=r, fill=(*rgb, 255))

    def label(txt: str, rgb: tuple[int, int, int], scale: float, cy_frac: float = 0.5) -> None:
        font = ImageFont.truetype(FONT_BOLD, int(S * scale))
        bb = d.textbbox((0, 0), txt, font=font)
        d.text(((S - (bb[2] - bb[0])) / 2 - bb[0], S * cy_frac - (bb[3] - bb[1]) / 2 - bb[1]), txt, fill=(*rgb, 255), font=font)

    if kind in TEXT_ICONS:
        bg, txt, fg, sc = TEXT_ICONS[kind]
        box(bg)
        label(txt, fg, sc)
    elif kind == "supacsv":
        box((37, 99, 235))
        d.polygon([
            (S * 0.56, S * 0.16), (S * 0.26, S * 0.54), (S * 0.49, S * 0.54),
            (S * 0.43, S * 0.84), (S * 0.74, S * 0.46), (S * 0.51, S * 0.46),
        ], fill=(255, 255, 255, 255))
    elif kind == "polars":
        box((20, 26, 46))
        for x1, y1, x2, y2, col in [
            (0.24, 0.20, 0.36, 0.78, (129, 140, 248)),
            (0.41, 0.28, 0.53, 0.66, (255, 255, 255)),
            (0.58, 0.36, 0.70, 0.56, (196, 181, 253)),
            (0.74, 0.42, 0.82, 0.50, (255, 255, 255)),
        ]:
            d.rounded_rectangle([S * x1, S * y1, S * x2, S * y2], radius=ss, fill=(*col, 255))
    elif kind == "deno":
        box((24, 24, 27))
        d.ellipse([S * 0.14, S * 0.14, S * 0.86, S * 0.86], outline=(255, 255, 255, 255), width=ss * 2)
        label("std", (255, 255, 255), 0.30)
    elif kind == "pyarrow":
        box((15, 23, 42))
        for dx, col in [(0.0, (56, 189, 248)), (0.26, (255, 255, 255))]:
            d.polygon([
                (S * (0.22 + dx), S * 0.28), (S * (0.46 + dx), S * 0.50), (S * (0.22 + dx), S * 0.72),
                (S * (0.33 + dx), S * 0.72), (S * (0.57 + dx), S * 0.50), (S * (0.33 + dx), S * 0.28),
            ], fill=(*col, 255))
    elif kind == "stdlib_csv":
        box((55, 118, 171))
        d.rounded_rectangle([S * 0.14, S * 0.76, S * 0.86, S * 0.86], radius=ss, fill=(255, 212, 59, 255))
        label("py", (255, 255, 255), 0.42, cy_frac=0.38)
    elif kind == "pandas":
        box((21, 4, 88))
        for x1, y1, x2, y2, col in [
            (0.26, 0.18, 0.38, 0.44, (255, 255, 255)), (0.26, 0.49, 0.38, 0.57, (255, 202, 40)),
            (0.26, 0.62, 0.38, 0.84, (255, 255, 255)), (0.45, 0.28, 0.57, 0.82, (255, 255, 255)),
            (0.64, 0.18, 0.76, 0.40, (255, 255, 255)), (0.64, 0.45, 0.76, 0.53, (231, 4, 136)),
            (0.64, 0.58, 0.76, 0.82, (255, 255, 255)),
        ]:
            d.rounded_rectangle([S * x1, S * y1, S * x2, S * y2], radius=ss, fill=(*col, 255))

    return img.resize((size, size), Image.Resampling.LANCZOS)


def triangle_wave(t: np.ndarray, period: float) -> np.ndarray:
    cyc = np.mod(np.maximum(t, 0.0) / period, 2.0)
    return np.where(cyc <= 1.0, cyc, 2.0 - cyc)


def to_premult(im: Image.Image) -> np.ndarray:
    arr = np.asarray(im, dtype=np.float32)
    a = arr[:, :, 3:4] / 255.0
    out = np.empty_like(arr)
    out[:, :, :3] = arr[:, :, :3] * a
    out[:, :, 3:4] = a
    return out


class Renderer:
    def __init__(self, spec: Spec, speed: float) -> None:
        self.spec = spec
        self.speed = speed
        n = len(spec.rows)

        # Row geometry scales cleanly from 3-row (Pyodide) up to 10-row (Bun/Node)
        table = {10: (72, 37, 50, 46), 7: (78, 40, 54, 50), 6: (82, 42, 56, 52), 5: (86, 44, 58, 54), 4: (90, 46, 60, 56)}
        self.row_h, self.ball_r, self.pill_h, self.icon_size = next(
            (v for k, v in table.items() if n >= k), (96, 49, 62, 58)
        )

        self.arena_pad_y = 20
        self.arena_y = 148
        self.arena_h = n * self.row_h + self.arena_pad_y * 2
        raw_h = self.arena_y + self.arena_h + 104
        self.H = raw_h + (raw_h % 2)

        max_chars = max(len(r.label) for r in spec.rows)
        self.icon_x = 36
        self.pill_x = self.icon_x + self.icon_size + 12
        self.pill_font_size = 18 if max_chars >= 26 else (19 if n >= 7 else 20)
        self.pill_w = 374 if max_chars >= 26 else (358 if self.icon_size <= 50 else 350)
        self.arena_x = self.pill_x + self.pill_w + 12
        self.arena_w = W - self.arena_x - 36

        self.sprite_pad = 16
        self.sprite_size = (self.ball_r + self.sprite_pad) * 2
        self.travel_px = self.arena_w - 2 * self.ball_r
        self.strip_x0 = self.arena_x - self.sprite_pad
        self.strip_w = self.travel_px + self.sprite_size
        self.fft_len = 1 << (self.strip_w - 1).bit_length()

        self.exposure_s = 0.50 / FPS
        self.supersonic_exposure_s = 0.85 / FPS

        self.bg = self._build_bg()
        self.sprites = [self._build_sprite(r.style.ball_rgb) for r in spec.rows]
        self.sprites_fft = [np.fft.rfft(s[0], n=self.fft_len, axis=1) for s in self.sprites]

    def _build_bg(self) -> np.ndarray:
        img = Image.new("RGBA", (W, self.H), (255, 255, 255, 255))
        d = ImageDraw.Draw(img)

        def centered(txt: str, y: int, font: ImageFont.FreeTypeFont, rgb: tuple[int, int, int]) -> None:
            bb = d.textbbox((0, 0), txt, font=font)
            d.text(((W - (bb[2] - bb[0])) / 2 - bb[0], y), txt, fill=(*rgb, 255), font=font)

        centered(self.spec.title, 40, ImageFont.truetype(FONT_BOLD, 40), (17, 24, 39))
        centered(self.spec.subtitle, 96, ImageFont.truetype(FONT_REG, 17), (100, 116, 139))

        d.rectangle(
            [self.arena_x, self.arena_y, self.arena_x + self.arena_w, self.arena_y + self.arena_h],
            fill=(241, 241, 241, 255),
        )

        f_reg = ImageFont.truetype(FONT_REG, self.pill_font_size)
        f_bold = ImageFont.truetype(FONT_BOLD, self.pill_font_size)
        for i, row in enumerate(self.spec.rows):
            cy = self.arena_y + self.arena_pad_y + i * self.row_h + self.row_h // 2
            img.alpha_composite(draw_icon(row.style.icon, self.icon_size), (self.icon_x, cy - self.icon_size // 2))
            py1 = cy - self.pill_h // 2
            d.rounded_rectangle([self.pill_x, py1, self.pill_x + self.pill_w, py1 + self.pill_h], radius=4, fill=(*row.style.pill_rgb, 255))
            font = f_bold if row.style.bold else f_reg
            bb = d.textbbox((0, 0), row.label, font=font)
            d.text((self.pill_x + 16 - bb[0], cy - (bb[3] - bb[1]) / 2 - bb[1] - 1), row.label, fill=(*row.style.text_rgb, 255), font=font)

        fy = self.arena_y + self.arena_h + 24
        centered(self.spec.footer1, fy, ImageFont.truetype(FONT_REG, 15), (107, 114, 128))
        centered(self.spec.footer2, fy + 26, ImageFont.truetype(FONT_REG, 14), (148, 163, 184))
        return np.asarray(img.convert("RGB"), dtype=np.float32)

    def _build_sprite(self, rgb: tuple[int, int, int]) -> tuple[np.ndarray, np.ndarray]:
        ss = 4
        S = self.sprite_size * ss
        c, r = S / 2.0, self.ball_r * ss

        shadow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
        ImageDraw.Draw(shadow).ellipse([c - r, c - r + 3 * ss, c + r, c + r + 3 * ss], fill=(0, 0, 0, 48))
        shadow = shadow.filter(ImageFilter.GaussianBlur(radius=4.5 * ss))

        ball = Image.new("RGBA", (S, S), (0, 0, 0, 0))
        ImageDraw.Draw(ball).ellipse([c - r, c - r, c + r, c + r], fill=(*rgb, 255))

        combined = Image.alpha_composite(shadow, ball).resize((self.sprite_size, self.sprite_size), Image.Resampling.LANCZOS)
        clean = ball.resize((self.sprite_size, self.sprite_size), Image.Resampling.LANCZOS)
        return to_premult(combined), to_premult(clean)

    def _blend_ball(self, frame: np.ndarray, cy: int, pos_px: float, sprite: np.ndarray, opacity: float) -> None:
        ix = int(math.floor(pos_px))
        frac = pos_px - ix
        y0 = cy - self.sprite_size // 2
        x0 = self.strip_x0 + ix

        shifted = np.zeros((self.sprite_size, self.sprite_size + 1, 4), dtype=np.float32)
        shifted[:, :-1] += sprite * ((1.0 - frac) * opacity)
        shifted[:, 1:] += sprite * (frac * opacity)

        region = frame[y0 : y0 + self.sprite_size, x0 : x0 + self.sprite_size + 1]
        region[:] = shifted[:, :, :3] + region * (1.0 - shifted[:, :, 3:4])

    def render_frame(self, t: float) -> np.ndarray:
        frame = self.bg.copy()
        for i, row in enumerate(self.spec.rows):
            cy = self.arena_y + self.arena_pad_y + i * self.row_h + self.row_h // 2
            period = (row.ms / 1000.0) / self.speed
            base_crossings = self.exposure_s / period
            head_px = float(triangle_wave(np.array([t]), period)[0]) * self.travel_px

            if t <= 1e-6 or base_crossings < 0.05:
                self._blend_ball(frame, cy, head_px, self.sprites[i][0], 1.0)
                continue

            supersonic = base_crossings >= 0.80
            exp = self.supersonic_exposure_s if supersonic else self.exposure_s
            n_samples = int(min(512, max(64, math.ceil((exp / period) * 240))))
            ts = np.linspace(max(0.0, t - exp), t, n_samples, dtype=np.float64)
            xs = triangle_wave(ts, period) * self.travel_px

            age = np.linspace(1.0, 0.0, n_samples, dtype=np.float32)
            weights = (0.65 + 0.35 * np.exp(-2.0 * age)) if supersonic else np.exp(-2.8 * age)
            weights /= weights.sum()

            hist = np.zeros(self.fft_len, dtype=np.float32)
            idx = np.floor(xs).astype(np.int32)
            frac = (xs - idx).astype(np.float32)
            np.add.at(hist, idx, (1.0 - frac) * weights)
            np.add.at(hist, idx + 1, frac * weights)

            conv = np.fft.irfft(self.sprites_fft[i] * np.fft.rfft(hist, n=self.fft_len)[None, :, None], n=self.fft_len, axis=1)
            strip = np.clip(conv[:, : self.strip_w, :], 0.0, 255.0)
            strip[:, :, 3] = np.clip(strip[:, :, 3], 0.0, 1.0)
            if supersonic:
                strip[:, :, :3] = np.clip(strip[:, :, :3] * 1.65, 0.0, 255.0)
                strip[:, :, 3] = np.clip(strip[:, :, 3] * 1.65, 0.0, 0.72)

            y0 = cy - self.sprite_size // 2
            x0, x1 = self.strip_x0, self.strip_x0 + self.strip_w
            sx0, sx1 = 0, self.strip_w
            left_lim, right_lim = self.arena_x - 4, self.arena_x + self.arena_w + 4
            if x0 < left_lim:
                sx0, x0 = left_lim - x0, left_lim
            if x1 > right_lim:
                sx1, x1 = self.strip_w - (x1 - right_lim), right_lim

            region = frame[y0 : y0 + self.sprite_size, x0:x1]
            src = strip[:, sx0:sx1]
            region[:] = src[:, :, :3] + region * (1.0 - src[:, :, 3:4])

            sprite = self.sprites[i][1] if supersonic else self.sprites[i][0]
            opacity = 0.78 if supersonic else max(0.78, min(0.95, 1.0 - base_crossings * 0.55))
            self._blend_ball(frame, cy, head_px, sprite, opacity)

        return np.clip(np.rint(frame), 0, 255).astype(np.uint8)


def render_video(spec: Spec, out_dir: Path, duration: float, speed: float) -> tuple[str, Path, float, int]:
    renderer = Renderer(spec, speed)
    out_path = out_dir / f"{spec.slug}.mp4"
    cmd = [
        "ffmpeg", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{W}x{renderer.H}", "-r", str(FPS), "-i", "-",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "16",
        "-preset", "medium", "-movflags", "+faststart", str(out_path),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdin is not None
    try:
        for f in range(int(round(duration * FPS))):
            proc.stdin.write(renderer.render_frame(f / FPS).tobytes())
    finally:
        proc.stdin.close()
    stderr = proc.stderr.read().decode() if proc.stderr else ""
    if proc.wait() != 0:
        raise RuntimeError(f"ffmpeg failed for {spec.slug}:\n{stderr}")
    return spec.slug, out_path, out_path.stat().st_size / (1024 * 1024), renderer.H


def main() -> None:
    parser = argparse.ArgumentParser(description="Render supacsv bouncing-ball benchmark videos.")
    parser.add_argument("--out-dir", type=Path, default=REPO_ROOT / "assets/videos")
    parser.add_argument("--duration", type=float, default=12.0, help="Seconds per video (default: 12)")
    parser.add_argument("--speed", type=float, default=0.2, help="Playback time scale (default: 0.2 = 5x slower)")
    parser.add_argument("--only", nargs="*", help="Only render these slugs (e.g. bun-parse python-encode)")
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--zip", dest="zip_path", nargs="?", const=REPO_ROOT / "assets/supacsv-bouncy-balls.zip", type=Path, help="Bundle rendered MP4s into a zip")
    args = parser.parse_args()

    specs = build_specs(args.speed)
    if args.only:
        specs = [s for s in specs if s.slug in set(args.only)]

    args.out_dir.mkdir(parents=True, exist_ok=True)
    rendered: list[Path] = []
    with ProcessPoolExecutor(max_workers=args.workers) as pool:
        futs = [pool.submit(render_video, s, args.out_dir, args.duration, args.speed) for s in specs]
        for fut in as_completed(futs):
            slug, path, mb, h = fut.result()
            rendered.append(path)
            print(f"{slug:16s} {W}x{h:<4d} {mb:5.2f} MB  ->  {path}", flush=True)

    if args.zip_path:
        args.zip_path.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(args.zip_path, "w", compression=zipfile.ZIP_STORED) as zf:
            for p in sorted(rendered):
                zf.write(p, arcname=p.name)
        print(f"Zipped {len(rendered)} videos -> {args.zip_path} ({args.zip_path.stat().st_size / (1024 * 1024):.2f} MB)")


if __name__ == "__main__":
    main()
