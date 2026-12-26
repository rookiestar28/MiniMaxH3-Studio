"""Child process of the two-process scratch session tests (not a test module).

It opens the process session below the given scratch root, makes one real media lease with
content, reports `<session name> <lease name> <grandchild pid or 0>` on one line, and then waits
until its parent closes its input or kills it. With `--grandchild` it also starts a long-lived
process the default way (`close_fds=False`, the hardest case for inherited descriptors) so that the
parent can prove the marker lock does not leak into a process that outlives its owner.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

# CRITICAL: the parent starts this file with `-I`, which ignores `PYTHONPATH` and the working
# directory. Without this line the package comes from the interpreter's editable install, which in a
# linked worktree is the main checkout, and the tests pass or fail for code that is not under test.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from comfyui_h3_context.adapters.media_scratch_session import process_session_root  # noqa: E402
from comfyui_h3_context.adapters.media_subprocess import create_output_lease  # noqa: E402


def main() -> None:
    root = Path(sys.argv[1])
    session = process_session_root(root)
    lease = create_output_lease(session, suffix=".mp4")
    lease.path.write_bytes(b"child lease bytes")
    grandchild = 0
    if "--grandchild" in sys.argv[2:]:
        started = subprocess.Popen(
            [sys.executable, "-I", "-c", "import time; time.sleep(300)"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=False,
        )
        grandchild = started.pid
    print(session.name, lease.directory.name, grandchild, flush=True)
    sys.stdin.readline()


if __name__ == "__main__":
    main()
