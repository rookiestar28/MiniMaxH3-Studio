"""Audited native reference AST digests and definition-time dependency closure.

Provenance identifies the audited input, not a runtime source/version pin. The full
reference class is conserved; its audited audio branches do not enable audio execution.
"""

from typing import TypedDict


class _ManifestData(TypedDict):
    source_revision: str
    source_blob: str
    definitions: tuple[tuple[str, str], ...]
    constants: tuple[tuple[str, str], ...]
    package_roots: tuple[str, ...]
    required_imports: tuple[str, ...]
    from_bindings: tuple[tuple[str, str], ...]
    envelope_bindings: tuple[tuple[str, str], ...]
    protected_builtins: tuple[str, ...]
    external_paths: tuple[str, ...]


MANIFEST_DATA: _ManifestData = {
    "source_revision": "95539f56344958339e39b7582a476267d489b0ee",  # pragma: allowlist secret
    "source_blob": "1ad3c6a4095fdcb756d6222f08ba589452b72091",  # pragma: allowlist secret
    "definitions": (
        (
            "align_frame_count",
            "sha256:815144140ac0f0c20a42a56f1168ca3086485456a52b4cb552b1d84c362c5cd3",
        ),
        (
            "video_latent_t",
            "sha256:ddbe78607984329c205ec059fbad8114c5055e2a639c64cb7aceeb685316b0af",
        ),
        (
            "temporal_shape",
            "sha256:5632544f143ed19e2cda997c2493292317d42bd117c572a4cb0bdf0e1c60b86f",
        ),
        ("adapt_canvas", "sha256:4872dd26ead7175bd6f64b3e145e484c23047029e2b6a1a9480823588872712f"),
        ("_resize", "sha256:96f2913538594100cb93e5b1c7bcb0d9b7c3fc9e9c174797c1a40410a4e3eb2f"),
        (
            "_encode_ref_audio",
            "sha256:b26132500b2e30d77567c5a5f39faf3beadbeadcf3e43c6235c8b467c6bdbed0",
        ),
        (
            "_empty_av_latent",
            "sha256:26fadedcd7bbed2d72094e8bb20ec2f4b4f3b125dad8eeba57f14092a6e3351d",
        ),
        (
            "MiniMaxH3ReferenceToVideo.define_schema",
            "sha256:cde309084fdcf7ce678d20c0e5514cf2faf7385b5de0127b675edb708dcf6e34",
        ),
        (
            "MiniMaxH3ReferenceToVideo.execute",
            "sha256:8c7e9e97008745c551ef4826decca6da20c9938417728c745c4ebc4bd686764b",
        ),
        (
            "MiniMaxH3ReferenceToVideo",
            "sha256:64add04a1467481e0b37d623140623946219fea3e4d5bc8ccac09a6494a67744",
        ),
    ),
    "constants": (
        (
            "CANVAS_MULTIPLE",
            "sha256:4bbc40eb232c133e8bfac3e9ad8c165931f54112e6a4d551c7f95e085ab55b32",
        ),
        (
            "BASE_SHORT_EDGE",
            "sha256:383289f43aec04145db7c86df39ccb6565aaf082853fb99f94e3429cd7684556",
        ),
        ("MAX_PIXELS", "sha256:ff31347e6d92b88b7149ba78d54671ce195da18493b701b5900584aab950956c"),
        (
            "REF_IMAGE_SHORT_EDGE",
            "sha256:a60810bf232af0fd71e3fb9a7bba6bdec75c7beb956760663bbb41bf3102ed10",
        ),
        ("FPS", "sha256:27b17d774039c50a8b7aef6aaf060822b36c06f89a6b813fce2ada32caaaf0a9"),
        (
            "AUDIO_LATENT_FPS",
            "sha256:ddd3a27d187f8af6911bdaab2b520ec49bae831f1c30d48f923cc0440d2dff98",
        ),
    ),
    "package_roots": ("comfy", "math", "node_helpers", "nodes", "torch"),
    "required_imports": (
        "comfy.audio",
        "comfy.model_management",
        "comfy.nested_tensor",
        "comfy.utils",
        "math",
        "node_helpers",
        "nodes",
        "torch",
    ),
    "from_bindings": (("io", "comfy_api.latest"),),
    "envelope_bindings": (("ComfyExtension", "comfy_api.latest"),),
    "protected_builtins": (
        "ValueError",
        "classmethod",
        "getattr",
        "len",
        "list",
        "max",
        "min",
        "range",
        "round",
        "staticmethod",
    ),
    "external_paths": (
        "comfy.audio.resample",
        "comfy.model_management.intermediate_device",
        "comfy.nested_tensor.NestedTensor",
        "comfy.utils.common_upscale",
        "io.Audio.Input",
        "io.Autogrow.Input",
        "io.Autogrow.TemplatePrefix",
        "io.Clip.Input",
        "io.Combo.Input",
        "io.ComfyNode",
        "io.Conditioning.Output",
        "io.Image.Input",
        "io.Int.Input",
        "io.Latent.Output",
        "io.NodeOutput",
        "io.Schema",
        "io.String.Input",
        "io.Vae.Input",
        "math.sqrt",
        "node_helpers.conditioning_set_values",
        "nodes.MAX_RESOLUTION",
        "torch.zeros",
    ),
}
