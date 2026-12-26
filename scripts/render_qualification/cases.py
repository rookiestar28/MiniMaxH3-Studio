"""The fixed corpus: phase order, case lists and evidence names. Test design, not results."""

from __future__ import annotations

from typing import Any, Final

from comfyui_h3_context.core.composition_contract import MAX_LANDMARKS_PER_ASSET

PHASES: Final = (
    "runtime",
    "sources",
    "commands1",
    "commands2",
    "commands3",
    "commands4",
    "commands5",
    "wipes",
    "merge",
    "raster1",
    "raster2",
    "title-matrix",
    "title-browser",
    "title-budget",
    "title-alpha",
    "title-loop",
    "generated",
    "bootstrap",
    "long-run",
    "assemble",
    "qualified",
    "generated-qualified",
)

RUNTIME_RECORD: Final = "final-corpus-runtime.json"
COMMAND_REPORT: Final = "command-qualification-report-integration-01.json"
CANDIDATE_REPORT: Final = "authoring_renderer_qualification_v1.candidate.json"

# One process may not outlive the image-source lifetime, so the operations are split.
COMMAND_PARTS: Final = (
    "create_track remove_track reorder_track set_track_enabled set_track_locked "
    "insert_asset_clip insert_title_clip",
    "replace_clip_asset remove_clip move_clip move_group trim_clip split_clip merge_clips",
    "insert_range overwrite_range ripple_delete ripple_trim roll_edit slip_clip slide_clip",
    "set_clip_enabled set_visual_transform set_crop set_opacity_blend set_text_content "
    "set_text_style set_transition",
    "set_effect set_clip_audio select_clips undo redo rebase_transaction",
)

RASTER_PARTS: Final = (
    "normal opacity crop position rotation brightness multiply screen dissolve title "
    "title_italic title_bold",
    "title_bold_italic title_left title_right title_spacing title_background title_tab_left "
    "title_tab_center title_tab_right anchor title_tab_multi_left title_tab_multi_center "
    "title_tab_multi_right",
)
RASTER_CASES: Final = tuple(name for part in RASTER_PARTS for name in part.split())

SOURCE_CASES: Final = (
    "cfr_audio",
    "cfr_silent",
    "vfr",
    "cpu_image",
    "audio_gap",
    "owner_handoff",
    "overlay_audio_excluded",
    "overlay_only_audible",
    "overlay_only_silent",
    "dual_role",
    "disabled_primary_overlay",
)
AUDIBLE_SOURCE_CASES: Final = frozenset(
    {"cfr_audio", "vfr", "audio_gap", "owner_handoff", "dual_role"}
)
SOURCE_FRAMES: Final = 24

GENERATED_SECONDS: Final = 8
GENERATED_FPS: Final = 24

# Long clips of marked frames, as (name, source frames per second, source frames): over 400
# distinct frames of a 24 fps source (408 is 17 s), and the product's per-source frame cap. Only
# 60 fps reaches the cap, because one source may last 30 s. The composition is 24 fps whatever the
# source's rate.
LONG_RUN_CASES: Final = (
    ("long-24", 24, 408),
    ("long-cap-60", 60, MAX_LANDMARKS_PER_ASSET),
)
LONG_RUN_REPORT: Final = "long-run-report.json"


def long_run_output_frames(rate: int, frames: int) -> int:
    """The length of the 24 fps composition that holds a whole source of this rate."""
    return frames * 24 // rate


# The longest composition the render contract admits (probe and receipt bounds).
MAX_FRAMES: Final = 3600

BUDGET_CASES: Final = ("unadorned-one-line", "unadorned-32-lines", "decorated-32-lines")

SERVICE_ROW_CASES: Final = (
    "audio",
    "silent",
    "overlay",
    "dual",
    "vfr",
    "active_child_cancel",
    "deadline",
    "full_extent_workspace_release",
)

TITLE_SAMPLE_FRAMES: Final = (0, 6, 11)

_RED: Final = [255, 0, 0, 255]
_GREEN: Final = [0, 255, 0, 255]
_BLUE: Final = [0, 0, 255, 255]

TitleCase = tuple[str, dict[str, Any], dict[str, Any]]
_UNCHANGED_CLIP: Final[dict[str, Any]] = {}

# (case name, changes to the title's text, changes to the title clip)
TITLE_CASES: Final[tuple[TitleCase, ...]] = (
    ("equal", {"content": "H3\nH3"}, {}),
    ("unequal-background", {"content": "H3\nH3H3H3", "background_rgba": _RED}, {}),
    ("blank-trailing", {"content": "H3\n\nH3\n", "background_rgba": _RED}, {}),
    (
        "all-blank",
        {
            "content": "\n\n",
            "background_rgba": _RED,
            "stroke": {"rgba": _GREEN, "width_px": 2},
        },
        {},
    ),
    *[
        ("tabs-" + align, {"content": "H\tH\nHHHHH", "align": align}, _UNCHANGED_CLIP)
        for align in ("left", "center", "right")
    ],
    ("stroke-1", {"stroke": {"rgba": _GREEN, "width_px": 1}}, {}),
    ("stroke-32", {"stroke": {"rgba": _GREEN, "width_px": 32}}, {}),
    (
        "shadow-zero",
        {
            "fill_rgba": [255, 255, 255, 0],
            "shadow": {"rgba": _BLUE, "offset_x_px": 0, "offset_y_px": 0},
        },
        {},
    ),
    *[
        (
            "shadow-" + str(offset),
            {
                "stroke": {"rgba": _GREEN, "width_px": 2},
                "shadow": {"rgba": _BLUE, "offset_x_px": offset, "offset_y_px": -offset},
            },
            _UNCHANGED_CLIP,
        )
        for offset in (-64, 64)
    ],
    *[
        (
            "padding-" + str(pad),
            {"background_rgba": _RED, "background_padding_px": pad},
            _UNCHANGED_CLIP,
        )
        for pad in (1, 64)
    ],
    (
        "translucent",
        {
            "fill_rgba": [255, 255, 255, 128],
            "stroke": {"rgba": [0, 255, 0, 128], "width_px": 4},
            "shadow": {"rgba": [0, 0, 255, 128], "offset_x_px": 4, "offset_y_px": 4},
            "background_rgba": [255, 0, 0, 128],
            "background_padding_px": 8,
        },
        {},
    ),
    (
        "overlap",
        {
            "content": "H3\nH3",
            "line_height_bp": 7500,
            "background_rgba": _RED,
            "shadow": {"rgba": _BLUE, "offset_x_px": 12, "offset_y_px": 20},
        },
        {},
    ),
    (
        "rotate",
        {
            "stroke": {"rgba": _GREEN, "width_px": 2},
            "shadow": {"rgba": _BLUE, "offset_x_px": 14, "offset_y_px": -9},
            "background_rgba": _RED,
            "background_padding_px": 3,
        },
        {"transform": {"rotation_mdeg": 90000}},
    ),
    (
        "scale-anchor",
        {
            "stroke": {"rgba": _GREEN, "width_px": 2},
            "shadow": {"rgba": _BLUE, "offset_x_px": 8, "offset_y_px": -8},
        },
        {
            "transform": {
                "scale_x_bp": 15000,
                "scale_y_bp": 7500,
                "anchor_x_bp": 4000,
                "anchor_y_bp": 6000,
            },
            "opacity_bp": 7500,
        },
    ),
    (
        "delay-dissolve",
        {"stroke": {"rgba": _GREEN, "width_px": 2}},
        {
            "start_frame": 3,
            "duration_frames": 9,
            "transition": {"kind": "cross_dissolve_v1", "duration_frames": 4},
        },
    ),
    (
        "32-terminal",
        {
            "content": "\n".join(["H3"] * 32) + "\n",
            "size_px": 8,
            "stroke": {"rgba": _GREEN, "width_px": 1},
        },
        {},
    ),
    *[
        (
            "half-line-" + branch + suffix,
            {
                "content": "\n".join(["H3"] * 32) + ("\n" if suffix else ""),
                "size_px": 30,
                "line_height_bp": 7500,
                "background_rgba": _RED,
                **({"background_padding_px": 1} if branch == "decorated" else {}),
            },
            _UNCHANGED_CLIP,
        )
        for branch in ("plain", "decorated")
        for suffix in ("", "-terminal")
    ],
    (
        "half-line-interior-blank",
        {
            "content": "H3\n\nH3\n",
            "size_px": 18,
            "line_height_bp": 12500,
            "background_rgba": _RED,
        },
        {},
    ),
)
