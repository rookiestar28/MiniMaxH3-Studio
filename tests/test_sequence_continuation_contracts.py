"""The two continuation nodes as the node surface declares them: contract, binding and maturity.

These checks need no tensor library, so they run wherever the package imports. They pin the three
places a registered node must agree with: the class the host loads, the declarative contract, and
the binding manifest a field-sync layer reads.
"""

from __future__ import annotations

from comfyui_h3_context import nodes as registered
from comfyui_h3_context import sequence_continuation_nodes as continuation
from comfyui_h3_context.core.capability_manifest import (
    PUBLIC_NODE_DISPLAY_NAMES,
    PUBLIC_NODE_IDS,
    BindingSensitivity,
    CapabilityMaturity,
    build_default_binding_manifest,
)
from comfyui_h3_context.core.node_contracts import default_node_contract_registry

_NODES = tuple(continuation.CONTINUATION_NODES.values())


def test_both_nodes_are_registered_under_their_namespaced_ids_and_display_names() -> None:
    for node_id, node in continuation.CONTINUATION_NODES.items():
        assert node_id.startswith("comfyui_h3_context.H3Context.SequenceContinuation")
        assert registered.NODE_CLASS_MAPPINGS[node_id] is node
        assert (
            registered.NODE_DISPLAY_NAME_MAPPINGS[node_id]
            == (continuation.CONTINUATION_DISPLAY_NAMES[node_id])
        )
    assert len(registered.NODE_CLASS_MAPPINGS) == 30


def test_the_public_lists_name_the_same_nodes_in_the_same_order_as_the_registry() -> None:
    contract_ids = tuple(item.node_id for item in default_node_contract_registry().definitions)
    assert PUBLIC_NODE_IDS == contract_ids
    assert len(PUBLIC_NODE_DISPLAY_NAMES) == len(PUBLIC_NODE_IDS)
    public_names = dict(zip(PUBLIC_NODE_IDS, PUBLIC_NODE_DISPLAY_NAMES, strict=True))
    for node_id in continuation.CONTINUATION_NODES:
        assert public_names[node_id] == registered.NODE_DISPLAY_NAME_MAPPINGS[node_id]


def test_each_contract_describes_the_class_the_host_loads() -> None:
    registry = default_node_contract_registry()
    for node in _NODES:
        contract = registry.get(node.NODE_ID)
        declared = node.INPUT_TYPES()["required"]
        assert contract.category == node.CATEGORY
        assert tuple(socket.name for socket in contract.inputs) == tuple(declared)
        assert tuple(socket.socket_type.value for socket in contract.inputs) == tuple(
            declared[name][0] for name in declared
        )
        assert tuple(socket.name for socket in contract.outputs) == node.RETURN_NAMES
        assert tuple(socket.socket_type.value for socket in contract.outputs) == node.RETURN_TYPES
        assert all(socket.required for socket in contract.inputs + contract.outputs)
        assert contract.roadmap_stage == "M26-11"
        assert contract.executable is False


def test_every_socket_name_is_unique_so_a_pass_through_node_names_its_outputs_apart() -> None:
    finish = default_node_contract_registry().get(continuation.FINISH_NODE_ID)
    names = [socket.name for socket in finish.inputs + finish.outputs]
    assert len(names) == len(set(names)) == 5
    assert finish.outputs[0].name != "images"
    assert continuation.H3SequenceContinuationFinishNode.RETURN_NAMES == (
        "trimmed_images",
        "trimmed_audio",
    )


def test_a_handle_binds_as_a_runtime_only_value_and_nothing_else_changed_class() -> None:
    manifest = build_default_binding_manifest()
    handles = [
        binding
        for binding in manifest.bindings
        if binding.node_id in continuation.CONTINUATION_NODES and binding.port_name == "handle"
    ]
    assert {binding.node_id for binding in handles} == set(continuation.CONTINUATION_NODES)
    for binding in handles:
        assert binding.sensitivity is BindingSensitivity.MEDIA_RUNTIME
        assert binding.runtime_only is True
        assert binding.visibility.value == "advanced"
    # IMPORTANT: the rule is keyed on the continuation family. A text field of any other node must
    # keep the class it had, or an unrelated input would silently stop being persisted.
    media_runtime_strings = {
        binding.node_id
        for binding in manifest.bindings
        if binding.socket_type == "STRING"
        and binding.sensitivity is BindingSensitivity.MEDIA_RUNTIME
    }
    assert media_runtime_strings == set(continuation.CONTINUATION_NODES)


def test_both_nodes_are_declared_deterministic() -> None:
    capabilities = build_default_binding_manifest().capabilities
    for name in ("node.sequencecontinuationtail", "node.sequencecontinuationfinish"):
        assert capabilities.get(name).maturity is CapabilityMaturity.DETERMINISTIC
