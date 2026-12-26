"""Observe actual native child import origins without changing its assertions or subject."""

from __future__ import annotations

import hashlib
import os
import runpy
import sys
from pathlib import Path

from scripts.render_qualification.common import PACKAGE, ROOT, require, write_json
from scripts.render_qualification.settings import Settings


def record(script: Path, settings: Settings) -> None:
    candidate = (ROOT, "candidate_subject")
    host = (settings.comfyui_root.resolve(), "readonly_comfy_types")
    venv = (Path(sys.prefix).resolve(), "owned_venv")
    runtime = (Path(sys.base_prefix).resolve(), "python_runtime")
    rows = []
    for name, module in sorted(sys.modules.copy().items()):
        raw = getattr(module, "__file__", None)
        if not isinstance(raw, str):
            continue
        path = Path(raw).resolve()
        if not path.is_file():
            continue
        # The owned environment lives inside the tree; classify it more precisely first.
        selected = next(
            (
                (root, label)
                for root, label in (venv, candidate, host, runtime)
                if path.is_relative_to(root)
            ),
            None,
        )
        if selected is None:
            raise RuntimeError("unexpected_import_origin")
        root, label = selected
        system = {"site-packages", "dist-packages"} & set(path.relative_to(root).parts)
        require(label != "python_runtime" or not system, "system_package_import_forbidden")
        body = path.read_bytes()
        rows.append(
            {
                "module": name,
                "origin": label,
                "path": path.relative_to(root).as_posix(),
                "bytes": len(body),
                "sha256": hashlib.sha256(body).hexdigest(),
            }
        )
    write_json(
        settings.evidence / f"{script.stem}.imports-{os.getpid()}.json",
        {
            "script": script.name,
            "python": sys.version,
            "executable": Path(sys.executable).relative_to(ROOT).as_posix(),
            "no_system_site_packages": sys.prefix != sys.base_prefix,
            "actual_loaded_file_origins": rows,
        },
    )


def main() -> None:
    script = Path(sys.argv[1]).resolve()
    require(script.is_relative_to(PACKAGE), "script_outside_apparatus")
    sys.argv = sys.argv[1:]
    settings = Settings.from_environment()
    try:
        runpy.run_path(str(script), run_name="__main__")
    finally:
        record(script, settings)


if __name__ == "__main__":
    main()
