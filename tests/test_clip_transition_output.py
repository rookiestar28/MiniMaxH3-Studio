"""A transition try's saved video: the folder rule and the one store entry of a placed video."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from comfyui_h3_context.adapters import clip_transition_output as output_module
from comfyui_h3_context.adapters.clip_transition_output import (
    ClipTransitionStore,
    output_prefix,
    read_saved_output,
)
from comfyui_h3_context.adapters.segment_artifact_store import (
    ArtifactStorePolicy,
    PrivateSegmentArtifactStore,
)
from comfyui_h3_context.core.clip_transition import ClipTransitionError
from comfyui_h3_context.core.clip_transition_protocol import SavedOutput

OPERATION = "transition-00000000000000000000000000000001"
FOLDER = f"h3_clip_transition/{OPERATION}-1"
NAME = "transition_00001_.mp4"


def _saved(root: Path, name: str = NAME, body: bytes = b"video") -> Path:
    folder = root / "h3_clip_transition" / f"{OPERATION}-1"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / name).write_bytes(body)
    return folder


def test_the_prefix_is_the_tries_own_folder() -> None:
    assert output_prefix(OPERATION, 2) == f"h3_clip_transition/{OPERATION}-2/transition"


@pytest.mark.parametrize("subfolder", [FOLDER, FOLDER.replace("/", "\\")], ids=["posix", "windows"])
def test_the_one_file_of_the_tries_folder_is_read(tmp_path: Path, subfolder: str) -> None:
    _saved(tmp_path)
    assert read_saved_output(tmp_path, OPERATION, 1, SavedOutput(NAME, subfolder)) == b"video"


@pytest.mark.parametrize(
    ("name", "subfolder", "attempt"),
    [
        (NAME, FOLDER, 2),
        (NAME, "h3_clip_transition", 1),
        (NAME, f"../{FOLDER}", 1),
        ("other_00001_.mp4", FOLDER, 1),
        ("transition_00001_.webm", FOLDER, 1),
        ("../transition_00001_.mp4", FOLDER, 1),
        ("transition_00002_.mp4", FOLDER, 1),
    ],
)
def test_another_name_folder_or_try_is_refused(
    tmp_path: Path, name: str, subfolder: str, attempt: int
) -> None:
    _saved(tmp_path)
    with pytest.raises(ClipTransitionError) as refusal:
        read_saved_output(tmp_path, OPERATION, attempt, SavedOutput(name, subfolder))
    assert refusal.value.code == "transition_output_refused"


def test_a_folder_with_a_second_file_is_refused(tmp_path: Path) -> None:
    folder = _saved(tmp_path)
    (folder / "transition_00002_.mp4").write_bytes(b"other")
    with pytest.raises(ClipTransitionError):
        read_saved_output(tmp_path, OPERATION, 1, SavedOutput(NAME, FOLDER))


@pytest.mark.parametrize("over", [False, True], ids=["at-the-bound", "over-the-bound"])
def test_the_saved_video_is_read_up_to_its_bound_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, over: bool
) -> None:
    assert output_module.MAX_OUTPUT_BYTES == 64 * 1024 * 1024
    _saved(tmp_path, body=b"123456789")
    monkeypatch.setattr(output_module, "MAX_OUTPUT_BYTES", 8 if over else 9)
    report = SavedOutput(NAME, FOLDER)

    if over:
        with pytest.raises(ClipTransitionError) as refusal:
            read_saved_output(tmp_path, OPERATION, 1, report)
        assert refusal.value.code == "transition_output_refused"
    else:
        assert read_saved_output(tmp_path, OPERATION, 1, report) == b"123456789"


def test_a_placed_video_is_one_complete_entry_of_its_size(tmp_path: Path) -> None:
    opened: list[PrivateSegmentArtifactStore] = []
    now = 1_800_000_000_000

    def open_store() -> PrivateSegmentArtifactStore:
        policy = ArtifactStorePolicy(
            max_artifact_bytes=1_024 * 1_024,
            max_total_bytes=4 * 1_024 * 1_024,
            max_entries=8,
            ttl_seconds=604_800,
            max_concurrent_writes=2,
            max_recovery_entries=16,
        )
        opened.append(
            PrivateSegmentArtifactStore(tmp_path / "store", policy=policy, clock_ms=lambda: now)
        )
        return opened[-1]

    kept = ClipTransitionStore(open_store=open_store, clock_ms=lambda: now)
    arguments: dict[str, Any] = {
        "editor_handle": "authoring-00000000000000000000000000000001",
        "editor_revision": 0,
        "operation_id": OPERATION,
        "width": 864,
        "height": 480,
    }
    receipt, store = kept.keep(b"placed video", **arguments)
    again, same = kept.keep(b"another", **arguments)

    assert store is same and len(opened) == 1
    assert receipt.shape == (80, 480, 864, 3) and receipt.format_label == "mp4"
    assert receipt.byte_length == len(b"placed video")
    assert receipt.expires_at_ms - receipt.created_at_ms == 604_800_000
    assert receipt.artifact_id != again.artifact_id
    inspection = store.inspect(receipt, maximum_bytes=receipt.byte_length)
    assert inspection.status.value == "reusable"
