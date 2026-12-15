"""Bounded, independently isolated native media-session regression harness."""

from __future__ import annotations

import ctypes
import json
import os
import sys
import time
from decimal import Decimal
from pathlib import Path

from comfyui_h3_context.adapters.media_subprocess import (
    MediaProcessInvocation,
    ProcessStatus,
    SubprocessMediaRunner,
)

TOOL = """
import json,os,signal,sys,time
from pathlib import Path
target=Path(sys.argv[1])
if os.getpid()!=os.getpgrp() or os.getpid()!=os.getsid(0):
    target.write_text(json.dumps(dict(isolated=False,processes=[])))
    sys.exit(27)
signal.signal(signal.SIGTERM,signal.SIG_IGN)
r,w=os.pipe()
child=os.fork()
if child==0:
    os.close(r)
    os.write(w,b'R'); os.close(w)
    while True: time.sleep(.1)
os.close(w)
assert os.read(r,1)==b'R'; os.close(r)
def identity(pid):
    s=Path('/proc/'+str(pid)+'/stat').read_text()
    return [pid,int(s[s.rfind(')')+2:].split()[19])]
staging=target.with_suffix('.partial')
staging.write_text(json.dumps(dict(isolated=True,processes=[identity(os.getpid()),identity(child)])))
os.replace(staging,target)
while True: time.sleep(.1)
"""


class Cancellation:
    def __init__(self, path: Path) -> None:
        self.path = path

    def is_cancelled(self) -> bool:
        return self.path.is_file()


def main() -> None:
    if sys.platform != "linux" or len(sys.argv) != 3:
        raise RuntimeError("native_harness_unavailable")
    # Isolated single-thread owner adopts the synthetic grandchild for actual reap proof.
    libc = ctypes.CDLL(None, use_errno=True)
    call = libc.prctl
    call.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]
    call.restype = ctypes.c_int
    if call(36, 1, 0, 0, 0) != 0:
        raise OSError("subreaper_unavailable")
    cause, target = sys.argv[1], Path(sys.argv[2])
    invocation = MediaProcessInvocation(
        tool="ffmpeg",
        executable=sys.executable,
        argv=(sys.executable, "-I", "-S", "-B", "-c", TOOL, str(target)),
        protocol_whitelist=("file",),
        format_whitelist=("mp4",),
        codec_whitelist=("h264",),
        timeout_seconds=Decimal("0.5"),
        max_stdout_bytes=4096,
        max_stderr_bytes=4096,
    )
    started = time.monotonic()
    capture = SubprocessMediaRunner().run(
        invocation, cancellation=Cancellation(target) if cause == "cancel" else None
    )
    deadline = time.monotonic() + 1
    while time.monotonic() < deadline:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
            if pid == 0:
                time.sleep(0.01)
        except ChildProcessError:
            break
    observation = json.loads(target.read_text())
    remaining = []
    for pid, start in observation["processes"]:
        try:
            value = Path(f"/proc/{pid}/stat").read_text()
            if int(value[value.rfind(")") + 2 :].split()[19]) == start:
                remaining.append(pid)
        except FileNotFoundError:
            pass
    print(
        json.dumps(
            dict(
                status=(
                    capture.status.value
                    if isinstance(capture.status, ProcessStatus)
                    else capture.status
                ),
                isolated=observation["isolated"],
                remaining=remaining,
                cleanup_succeeded=capture.cleanup_succeeded,
                elapsed=time.monotonic() - started,
            )
        ),
        flush=True,
    )


if __name__ == "__main__":
    main()
