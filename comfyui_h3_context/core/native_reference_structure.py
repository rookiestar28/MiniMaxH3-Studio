"""Parse-only admission of the native reference conditioning definition and its closure.

Only audited definitions and consumed literal constants are compared. Provenance identifies
the accepted source, not a whole-file or version pin. Auditing the complete definition,
including its audio branches, does not authorize audio execution.
"""

from __future__ import annotations

import ast
from dataclasses import asdict, dataclass, replace
from enum import Enum

from . import native_baseline_v0_44 as lineage_v0_44
from . import native_t2va_structure as structure
from .native_reference_baseline import MANIFEST_DATA

NATIVE_REFERENCE_CLASSIFIER_SCHEMA = "h3.native_reference_structure.v1"
NATIVE_REFERENCE_MANIFEST_SCHEMA = "h3.native_reference_baseline_manifest.v1"


class ReferenceStructureReason(str, Enum):
    ADMITTED = "native_reference_structure_admitted"
    CHANGED = "native_reference_structure_changed"
    UNPARSABLE = "native_reference_structure_unparsable"


@dataclass(frozen=True, slots=True)
class NativeReferenceBaselineManifest(structure.NativeT2VABaselineManifest):
    def to_wire(self) -> dict[str, object]:
        return {
            **structure.NativeT2VABaselineManifest.to_wire(self),
            "schema": NATIVE_REFERENCE_MANIFEST_SCHEMA,
            "classifier_schema": NATIVE_REFERENCE_CLASSIFIER_SCHEMA,
        }


PRODUCTION_MANIFEST = NativeReferenceBaselineManifest(**MANIFEST_DATA)
# The audited production lineages, oldest first. The first is the original baseline and never
# changes; a lineage is added only by deriving it from audited upstream bytes. Admission is
# membership of a verdict's manifest fingerprint in this closed set, never a caller's table.
PRODUCTION_LINEAGES: tuple[NativeReferenceBaselineManifest, ...] = (
    PRODUCTION_MANIFEST,
    NativeReferenceBaselineManifest(**lineage_v0_44.REFERENCE_DATA),
)
PRODUCTION_FINGERPRINTS: frozenset[str] = frozenset(
    item.fingerprint for item in PRODUCTION_LINEAGES
)


@dataclass(frozen=True, slots=True)
class NativeReferenceStructureVerdict:
    reason: ReferenceStructureReason
    check: str
    manifest_fingerprint: str
    classifier_schema: str = NATIVE_REFERENCE_CLASSIFIER_SCHEMA

    @property
    def admitted(self) -> bool:
        return self.reason is ReferenceStructureReason.ADMITTED


def _classify(
    content: bytes, manifest: NativeReferenceBaselineManifest
) -> NativeReferenceStructureVerdict:
    try:
        envelope = structure._check_envelope(structure._parse(content), manifest)
        expected = dict(manifest.definitions) | dict(manifest.constants)
        # CRITICAL: T2VA omits reference execution. Audit the full reference class and
        # dependency closure here; a T2VA admission cannot bless changed reference behavior.
        for name, node in structure._surface_nodes(
            envelope.definitions, (name for name, _ in manifest.definitions), mask_keyframes=False
        ):
            if structure.definition_digest(node) != expected[name]:
                raise structure._changed("definition:" + name)
        for name, _ in manifest.constants:
            constant_node = envelope.constants.get(name)
            if (
                constant_node is None
                or structure.definition_digest(constant_node) != expected[name]
            ):
                raise structure._changed("constant:" + name)
    except structure._Refusal as refusal:
        reason = (
            ReferenceStructureReason.UNPARSABLE
            if refusal.reason is structure.StructureReason.UNPARSABLE
            else ReferenceStructureReason.CHANGED
        )
        return NativeReferenceStructureVerdict(reason, refusal.check, manifest.fingerprint)
    except RecursionError:
        return NativeReferenceStructureVerdict(
            ReferenceStructureReason.UNPARSABLE, "source_depth_limit", manifest.fingerprint
        )
    return NativeReferenceStructureVerdict(
        ReferenceStructureReason.ADMITTED, "admitted", manifest.fingerprint
    )


def classify_native_reference_source(content: bytes) -> NativeReferenceStructureVerdict:
    return structure.classify_lineages(content, PRODUCTION_LINEAGES, _classify)


def is_production_admission(value: object) -> bool:
    # CRITICAL: membership in the closed fingerprint set is the whole test; see the T2VA scope.
    return (
        type(value) is NativeReferenceStructureVerdict
        and value.admitted
        and value.classifier_schema == NATIVE_REFERENCE_CLASSIFIER_SCHEMA
        and value.manifest_fingerprint in PRODUCTION_FINGERPRINTS
    )


def derive_reference_manifest(
    content: bytes, *, source_revision: str, source_blob: str, definitions: tuple[str, ...]
) -> NativeReferenceBaselineManifest:
    """Maintainer/test derivation only; runtime admission accepts no external manifest."""
    raw = structure.derive_manifest(
        content,
        source_revision=source_revision,
        source_blob=source_blob,
        definitions=definitions,
        mask_keyframes=False,
    )
    tree = structure._parse(content)
    selected = raw.top_level_definitions()
    surface = [
        node
        for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
        and node.name in selected
    ]
    imports = [node for node in tree.body if isinstance(node, (ast.Import, ast.ImportFrom))]
    referenced = structure._referenced_globals(surface, imports)
    # CRITICAL: an unrelated literal version is not part of reference execution. Retain
    # consumed constants only; the envelope still guards every selected binding from mutation.
    scoped = replace(raw, constants=tuple(row for row in raw.constants if row[0] in referenced))
    return NativeReferenceBaselineManifest(**asdict(scoped))
