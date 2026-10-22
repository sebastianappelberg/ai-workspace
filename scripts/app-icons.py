#!/usr/bin/env python3
"""Draws the installable app's monogram icons into public/.

The PNGs are committed; run this again only to change the design:
    python3 scripts/app-icons.py
Colors are the default light theme's accent and on-accent (shared/theme.ts).
"""
import math, struct, sys, zlib
from pathlib import Path

INK, PAPER = (0x11, 0x11, 0x11), (0xFF, 0xFF, 0xFF)
# A "W" as one stroked path, in units of the icon's side; it stays inside the
# central 80% circle that maskable icons keep.
W = [(0.25, 0.33), (0.37, 0.68), (0.5, 0.42), (0.63, 0.68), (0.75, 0.33)]
STROKE = 0.085
RADIUS = 0.225  # corner radius of the rounded "any" icons


def segment_distance(px, py, a, b):
    (ax, ay), (bx, by) = a, b
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def rounded_square_distance(px, py, r):
    # Signed distance to a unit square with rounded corners (negative inside).
    qx, qy = abs(px - 0.5) - (0.5 - r), abs(py - 0.5) - (0.5 - r)
    return math.hypot(max(qx, 0), max(qy, 0)) + min(max(qx, qy), 0) - r


def draw(size, rounded):
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            px, py = (x + 0.5) / size, (y + 0.5) / size
            background = 1.0
            if rounded:
                background = max(0.0, min(1.0, 0.5 - rounded_square_distance(px, py, RADIUS) * size))
            d = min(segment_distance(px, py, W[i], W[i + 1]) for i in range(len(W) - 1))
            mark = max(0.0, min(1.0, (STROKE / 2 - d) * size + 0.5))
            color = [round(i + (p - i) * mark) for i, p in zip(INK, PAPER)]
            row += bytes(color) + bytes([round(255 * background)])
        rows.append(bytes(row))
    raw = zlib.compress(b"".join(rows), 9)

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", raw)
        + chunk(b"IEND", b"")
    )


def svg():
    hex_ = lambda c: "#" + "".join(f"{v:02x}" for v in c)
    points = " ".join(f"{x * 512:g},{y * 512:g}" for x, y in W)
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">'
        f'<rect width="512" height="512" rx="{RADIUS * 512:g}" fill="{hex_(INK)}"/>'
        f'<polyline points="{points}" fill="none" stroke="{hex_(PAPER)}" '
        f'stroke-width="{STROKE * 512:g}" stroke-linecap="round" stroke-linejoin="round"/>'
        "</svg>\n"
    )


def main():
    out = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / "public")
    out.mkdir(exist_ok=True)
    (out / "icon.svg").write_text(svg())
    # iOS rounds the apple-touch icon itself; Android masks the maskable one.
    for name, size, rounded in [
        ("apple-touch-icon.png", 180, False),
        ("icon-192.png", 192, True),
        ("icon-512.png", 512, True),
        ("icon-maskable-512.png", 512, False),
    ]:
        (out / name).write_bytes(draw(size, rounded))


main()
