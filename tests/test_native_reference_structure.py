"""Authored synthetic visual-reference source is parsed, never imported or executed."""

from __future__ import annotations

import builtins
import importlib
from collections.abc import Mapping, Sequence
from types import ModuleType
from typing import TYPE_CHECKING, cast

import pytest
from native_lineage_fixtures import (
    PATTERN_LINE,
    PATTERN_NAME,
    lineage_b_definitions,
    to_lineage_b,
    variant,
)
from native_t2va_fixtures import SYNTHETIC_SOURCE, synthetic_manifest

from comfyui_h3_context.core import native_t2va_structure as structure

if TYPE_CHECKING:
    from comfyui_h3_context.core.native_reference_structure import NativeReferenceBaselineManifest

# The committed reference production table (lineage A); a lineage added later never moves it.
PRODUCTION_MANIFEST_FINGERPRINT = (
    "sha256:561f208cc1b7a11ec8b9919d4adfd61e00e6937f26596146353f7924af9d9f6e"
)
_REFERENCE = """
def adapt_canvas(width: int, height: int):
    return max(CANVAS_MULTIPLE, width), max(CANVAS_MULTIPLE, height)


def _resize(frames, width, height, crop):
    return frames.resize(width, height, crop)


class MiniMaxH3ReferenceToVideo(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(node_id="MiniMaxH3ReferenceToVideo", inputs=[
            io.Clip.Input("clip"), io.Vae.Input("vae", optional=True),
            io.String.Input("prompt"),
            io.Autogrow.Input(
                "ref_images",
                optional=True,
                template=io.Autogrow.TemplatePrefix(input=io.Image.Input("ref_image"),
                    prefix="ref_image_",
                    min=0,
                    max=9,
                ),
            ),
            io.Autogrow.Input(
                "ref_videos",
                optional=True,
                template=io.Autogrow.TemplatePrefix(input=io.Image.Input("ref_video"),
                    prefix="ref_video_",
                    min=0,
                    max=3,
                ),
            )])

    @classmethod
    def execute(cls, clip, prompt, width, height, length, vae=None,
                ref_images=None, ref_videos=None):
        latent = _empty_av_latent(width, height, length)
        refs = []
        for image in (ref_images or {}).values():
            resized = _resize(image[:1], width, height, "disabled")
            refs.append({"type": "image", "data": resized})
        for name, video in (ref_videos or {}).items():
            canvas = adapt_canvas(video.width, video.height)
            frames = _resize(video, *canvas, "disabled")
            count = len(frames)
            if count < 5:
                raise ValueError("synthetic invalid frame count")
            while count % 17 != 5:
                count -= 1
            frames = frames[:count]
            sampled = frames[::FPS // 2]
            refs.append({"type": "video", "data": sampled, "name": name})
        tokens = clip.tokenize(prompt, minimax_ref_items=refs)
        positive = clip.encode_from_tokens_scheduled(tokens)
        return io.NodeOutput(positive, latent)
"""
_START = SYNTHETIC_SOURCE.index("class MiniMaxH3ReferenceToVideo")
_END = SYNTHETIC_SOURCE.index("class SyntheticExtension")
SOURCE = (
    SYNTHETIC_SOURCE[:_START]
    + _REFERENCE
    + "\n\n"
    + SYNTHETIC_SOURCE[_END:]
    + '\nNATIVE_VERSION = "synthetic-one"\n'
)
DEFINITIONS = (
    "align_frame_count",
    "video_latent_t",
    "temporal_shape",
    "_empty_av_latent",
    "adapt_canvas",
    "_resize",
    "MiniMaxH3ReferenceToVideo.define_schema",
    "MiniMaxH3ReferenceToVideo.execute",
    "MiniMaxH3ReferenceToVideo",
)


def _module() -> ModuleType:
    return importlib.import_module("comfyui_h3_context.core.native_reference_structure")


def _manifest() -> NativeReferenceBaselineManifest:
    return cast(
        "NativeReferenceBaselineManifest",
        _module().derive_reference_manifest(
            SOURCE.encode(),
            source_revision="synthetic-reference-revision",
            source_blob="1" * 40,
            definitions=DEFINITIONS,
        ),
    )


def test_reference_structure_has_its_own_closed_manifest_and_verdict() -> None:
    module = _module()
    manifest = _manifest()

    verdict = module._classify(SOURCE.encode(), manifest)

    assert verdict.admitted
    assert verdict.reason.value == "native_reference_structure_admitted"
    assert verdict.classifier_schema == "h3.native_reference_structure.v1"
    assert verdict.check == "admitted"
    assert not module.is_production_admission(verdict)
    assert not module.is_production_admission(
        structure._classify(SOURCE.encode(), synthetic_manifest())
    )
    assert manifest.to_wire()["schema"] == "h3.native_reference_baseline_manifest.v1"


@pytest.mark.parametrize(
    "old,new,definition",
    (
        (
            'node_id="MiniMaxH3ReferenceToVideo"',
            'node_id="OtherReferenceNode"',
            "MiniMaxH3ReferenceToVideo.define_schema",
        ),
        (
            'prefix="ref_image_"',
            'prefix="other_image_"',
            "MiniMaxH3ReferenceToVideo.define_schema",
        ),
        (
            'prefix="ref_video_"',
            'prefix="other_video_"',
            "MiniMaxH3ReferenceToVideo.define_schema",
        ),
        (
            'io.Image.Input("ref_video")',
            'io.Audio.Input("ref_video")',
            "MiniMaxH3ReferenceToVideo.define_schema",
        ),
        ("ref_images or {}", "ref_videos or {}", "MiniMaxH3ReferenceToVideo.execute"),
        (
            'refs.append({"type": "image"',
            'refs.append({"type": "video"',
            "MiniMaxH3ReferenceToVideo.execute",
        ),
        ("frames[:count]", "frames[:count - 1]", "MiniMaxH3ReferenceToVideo.execute"),
        ("count % 17 != 5", "count % 17 != 4", "MiniMaxH3ReferenceToVideo.execute"),
        ("frames[::FPS // 2]", "frames[::FPS]", "MiniMaxH3ReferenceToVideo.execute"),
        ("minimax_ref_items=refs", "minimax_ref_items=[]", "MiniMaxH3ReferenceToVideo.execute"),
        (
            "io.NodeOutput(positive, latent)",
            "io.NodeOutput(latent, positive)",
            "MiniMaxH3ReferenceToVideo.execute",
        ),
        ("max(CANVAS_MULTIPLE, width)", "max(CANVAS_MULTIPLE * 2, width)", "adapt_canvas"),
        ("frames.resize(width, height, crop)", "frames.resize(height, width, crop)", "_resize"),
        ("[1, 16, video", "[1, 32, video", "_empty_av_latent"),
    ),
)
def test_visual_reference_mutants_name_the_audited_definition(
    old: str, new: str, definition: str
) -> None:
    assert SOURCE.count(old) == 1

    verdict = _module()._classify(SOURCE.replace(old, new).encode(), _manifest())

    assert not verdict.admitted
    assert verdict.reason.value == "native_reference_structure_changed"
    assert verdict.check == "definition:" + definition


def test_reference_change_cannot_borrow_an_admitted_t2va_verdict() -> None:
    changed = SOURCE.replace("frames[::FPS // 2]", "frames[::FPS]")
    assert structure._classify(changed.encode(), synthetic_manifest()).admitted

    verdict = _module()._classify(changed.encode(), _manifest())

    assert not verdict.admitted
    assert verdict.check == "definition:MiniMaxH3ReferenceToVideo.execute"


@pytest.mark.parametrize(
    "old,new,expected",
    (
        ("FPS = 24", "FPS = 30", "constant:FPS"),
        ("CANVAS_MULTIPLE = 32", "CANVAS_MULTIPLE = 64", "constant:CANVAS_MULTIPLE"),
    ),
)
def test_reference_consumed_constants_remain_audited(old: str, new: str, expected: str) -> None:
    assert SOURCE.count(old) == 1
    verdict = _module()._classify(SOURCE.replace(old, new).encode(), _manifest())
    assert not verdict.admitted
    assert verdict.check == expected


@pytest.mark.parametrize(
    "changed",
    (
        SOURCE.replace('NATIVE_VERSION = "synthetic-one"', 'NATIVE_VERSION = "synthetic-two"'),
        SOURCE.replace('node_id="MiniMaxH3ImageToVideo"', 'node_id="UnselectedImageNode"'),
        SOURCE + "\ndef unselected_helper(value):\n    return value + 42\n",
    ),
    ids=("version-text", "unselected-definition", "new-unselected-helper"),
)
def test_unrelated_version_and_definitions_are_not_a_whole_source_pin(changed: str) -> None:
    verdict = _module()._classify(changed.encode(), _manifest())
    assert verdict.admitted


@pytest.mark.parametrize(
    "addition",
    (
        "\n_resize = other_helper\n",
        "\nFPS = 30\n",
        "\nMiniMaxH3ReferenceToVideo.execute = replacement\n",
        "\ndef unselected_hook():\n    global _resize\n    _resize = None\n",
        "\nsynthetic_private_marker()\n",
    ),
)
def test_definition_time_alias_or_global_mutation_never_admits(addition: str) -> None:
    verdict = _module()._classify((SOURCE + addition).encode(), _manifest())
    assert not verdict.admitted
    assert len(verdict.check) <= 128
    assert "synthetic_private_marker" not in verdict.check


@pytest.mark.parametrize(
    "payload",
    (
        b"not valid python !!!",
        b"\xff",
        b"x" * (structure.MAX_SOURCE_BYTES + 1),
        (SOURCE + "\npadding = [" + "0," * 9000 + "]\n").encode(),
        (SOURCE + "\npadding = " + "[" * 70 + "0" + "]" * 70 + "\n").encode(),
    ),
    ids=("syntax", "encoding", "source-bytes", "ast-nodes", "ast-depth"),
)
def test_reference_parse_envelope_bounds_are_closed_and_content_free(payload: bytes) -> None:
    verdict = _module()._classify(payload, _manifest())
    assert not verdict.admitted
    assert verdict.reason.value == "native_reference_structure_unparsable"
    assert len(verdict.check) <= 128
    assert "padding" not in verdict.check


SOURCE_B = to_lineage_b(SOURCE)


def _manifest_b() -> NativeReferenceBaselineManifest:
    return cast(
        "NativeReferenceBaselineManifest",
        _module().derive_reference_manifest(
            SOURCE_B.encode(),
            source_revision="synthetic-reference-b",
            source_blob="2" * 40,
            definitions=lineage_b_definitions(DEFINITIONS),
        ),
    )


def test_reference_lineages_are_tried_in_order_and_the_first_admission_wins() -> None:
    module = _module()
    a, b = _manifest(), _manifest_b()
    assert a.fingerprint != b.fingerprint
    for order in ((a, b), (b, a)):
        older = structure.classify_lineages(SOURCE.encode(), order, module._classify)
        newer = structure.classify_lineages(SOURCE_B.encode(), order, module._classify)
        assert older.admitted and older.manifest_fingerprint == a.fingerprint
        assert newer.admitted and newer.manifest_fingerprint == b.fingerprint
        assert newer.reason.value == "native_reference_structure_admitted"


def test_reference_refusal_comes_from_the_newest_lineage() -> None:
    module = _module()
    a, b = _manifest(), _manifest_b()
    for old, new, check in (
        ("frames[::FPS // 2]", "frames[::FPS]", "definition:MiniMaxH3ReferenceToVideo.execute"),
        ("[1, 16, video", "[1, 32, video", "definition:_av_latent"),
        (
            "_av_latent(width, height, video, audio)\n",
            "_av_latent(height, width, video, audio)\n",
            "definition:_empty_av_latent",
        ),
    ):
        verdict = structure.classify_lineages(
            variant(SOURCE_B, (old, new)).encode(), (a, b), module._classify
        )
        assert not verdict.admitted
        assert verdict.manifest_fingerprint == b.fingerprint
        assert verdict.check == check


@pytest.mark.parametrize(
    ("old", "new", "check"),
    (
        (PATTERN_LINE, PATTERN_NAME + ' = re.compile("x", re.I | re.S)\n', "admitted"),
        (PATTERN_LINE, PATTERN_NAME + " = len([1])\n", "envelope_assign"),
        (PATTERN_LINE, PATTERN_NAME + ' = re.compile("x", flags=re.I)\n', "envelope_assign"),
        ("import re\n", "import re as r\n", "envelope_assign"),
    ),
)
def test_reference_scope_uses_the_shared_closed_regex_form(old: str, new: str, check: str) -> None:
    verdict = _module()._classify(variant(SOURCE_B, (old, new)).encode(), _manifest_b())
    assert verdict.check == check
    assert verdict.admitted is (check == "admitted")


def test_reference_production_lineages_are_closed_and_led_by_the_unchanged_manifest() -> None:
    module = _module()
    lineages = module.PRODUCTION_LINEAGES
    assert type(lineages) is tuple and lineages
    assert lineages[0] is module.PRODUCTION_MANIFEST
    assert lineages[0].fingerprint == PRODUCTION_MANIFEST_FINGERPRINT
    assert type(module.PRODUCTION_FINGERPRINTS) is frozenset
    assert module.PRODUCTION_FINGERPRINTS == {item.fingerprint for item in lineages}
    assert len(module.PRODUCTION_FINGERPRINTS) == len(lineages)


def test_reference_production_admission_is_membership_in_the_closed_fingerprint_set(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    module = _module()
    a, b = _manifest(), _manifest_b()
    verdict_b = module._classify(SOURCE_B.encode(), b)
    assert verdict_b.admitted and not module.is_production_admission(verdict_b)
    monkeypatch.setattr(
        module, "PRODUCTION_FINGERPRINTS", frozenset({a.fingerprint, b.fingerprint})
    )
    assert module.is_production_admission(verdict_b)
    reason = module.ReferenceStructureReason
    verdict_type = module.NativeReferenceStructureVerdict
    assert not module.is_production_admission(
        verdict_type(reason.CHANGED, "definition:FPS", b.fingerprint)
    )
    assert not module.is_production_admission(
        verdict_type(reason.ADMITTED, "admitted", b.fingerprint, classifier_schema="other")
    )
    assert not module.is_production_admission(
        verdict_type(reason.ADMITTED, "admitted", "sha256:" + "0" * 64)
    )
    assert not module.is_production_admission({"manifest_fingerprint": b.fingerprint})


def test_reference_production_entry_point_tries_the_production_lineages_in_order(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    module = _module()
    a, b = _manifest(), _manifest_b()
    monkeypatch.setattr(module, "PRODUCTION_LINEAGES", (a, b))
    monkeypatch.setattr(
        module, "PRODUCTION_FINGERPRINTS", frozenset({a.fingerprint, b.fingerprint})
    )
    for source, manifest in ((SOURCE, a), (SOURCE_B, b)):
        verdict = module.classify_native_reference_source(source.encode())
        assert verdict.admitted and verdict.manifest_fingerprint == manifest.fingerprint
        assert module.is_production_admission(verdict)
    unrelated = module.classify_native_reference_source(b"x = 1\n")
    assert not unrelated.admitted and unrelated.manifest_fingerprint == b.fingerprint


def test_parse_only_classifier_never_imports_native_packages(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    module = _module()
    manifest = _manifest()
    original_import = builtins.__import__
    native_imports: list[str] = []

    def guarded_import(
        name: str,
        globals: Mapping[str, object] | None = None,
        locals: Mapping[str, object] | None = None,
        fromlist: Sequence[str] = (),
        level: int = 0,
    ) -> ModuleType:
        if name.split(".")[0] in {"torch", "nodes", "comfy", "comfy_api"}:
            native_imports.append(name)
            raise AssertionError("native imports are forbidden during structural observation")
        return original_import(name, globals, locals, fromlist, level)

    monkeypatch.setattr(builtins, "__import__", guarded_import)

    assert module._classify(SOURCE.encode(), manifest).admitted
    assert native_imports == []
