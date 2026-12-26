"""A source frame's own index as a 4x4 grid of black and white blocks, and its read-back.

A selection of hundreds of frames cannot be told apart by colour after encoding. Each block is one
bit, 16 pixels square so that it falls on whole macroblocks; a decode scaled to one pixel per block
gives sixteen values that a threshold reads exactly.
"""

from __future__ import annotations

from typing import Final

SIDE: Final = 64
CELLS: Final = 4
_BITS: Final = CELLS * CELLS
_WHITE: Final = b"\xff\xff\xff"
_BLACK: Final = b"\x00\x00\x00"
_THRESHOLD: Final = 128


def marked_frame(index: int) -> bytes:
    """One rgb24 frame of ``SIDE`` square that carries ``index``."""
    if not 0 <= index < 1 << _BITS:
        raise ValueError("frame index out of the marked range")
    width = SIDE // CELLS
    rows = []
    for row in range(CELLS):
        line = b"".join(
            (_WHITE if index >> (row * CELLS + column) & 1 else _BLACK) * width
            for column in range(CELLS)
        )
        rows.append(line * width)
    return b"".join(rows)


def marked_frames(count: int) -> bytes:
    return b"".join(marked_frame(index) for index in range(count))


def read_marks(gray: bytes) -> list[int]:
    """The index of each frame of a gray decode scaled to one pixel per block."""
    if len(gray) % _BITS:
        raise ValueError("decode is not whole frames")
    return [
        sum(1 << bit for bit, value in enumerate(gray[at : at + _BITS]) if value >= _THRESHOLD)
        for at in range(0, len(gray), _BITS)
    ]
