"""The Linux ABI audit of the package's native calls, held as a test.

The POSIX modules reach libc through `ctypes`. Each symbol they take, each raw system call number,
and each structure layout they read through it, is listed here with the architectures it was
verified on. A new symbol or number, another shape of raw call, a `ctypes.Structure` or another
library load fails until it is audited and listed.
"""

from __future__ import annotations

import ast
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

from comfyui_h3_context.core.media_host_class import HostClass

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = ROOT / "comfyui_h3_context"

# The architectures the Linux host classes stand for. A new class leaves every row below unverified.
LINUX_ARCHITECTURES = frozenset(
    item.value.partition("-")[2] for item in HostClass if item.value.startswith("linux-")
)
_X86_64_AND_ARM64 = frozenset({"x86_64", "arm64"})

# module -> libc symbol -> (the structure layout read through it, the verified architectures)
VERIFIED_CALLS: dict[str, dict[str, tuple[str | None, frozenset[str]]]] = {
    "adapters/posix_filesystem_qualifier.py": {
        "fstatfs": ("struct statfs: f_type, the first word", _X86_64_AND_ARM64),
    },
    "adapters/posix_job_supervisor.py": {
        "memfd_create": (None, _X86_64_AND_ARM64),
        "prctl": (None, _X86_64_AND_ARM64),
    },
    "adapters/posix_storage_ops.py": {"renameat2": (None, _X86_64_AND_ARM64)},
}
# module -> raw system call number -> (the call it is, the verified architectures). Both numbers
# are in the range the kernel numbers alike on every architecture.
VERIFIED_SYSTEM_CALLS: dict[str, dict[int, tuple[str, frozenset[str]]]] = {
    "adapters/posix_job_supervisor.py": {
        424: ("pidfd_send_signal", _X86_64_AND_ARM64),
        434: ("pidfd_open", _X86_64_AND_ARM64),
    },
}
# module -> ctypes.Structure class -> the verified architectures. The POSIX modules declare none.
VERIFIED_STRUCTURES: dict[str, dict[str, frozenset[str]]] = {}

_OWN_LIBC = "ctypes.CDLL(None, use_errno=True)"
_LOADERS = frozenset({"CDLL", "PyDLL", "LoadLibrary", "cdll", "pydll"})
_STRUCTURE_BASES = frozenset({"Structure", "Union", "BigEndianStructure", "LittleEndianStructure"})


@dataclass(frozen=True)
class NativeUse:
    loads: int
    symbols: frozenset[str]
    structures: frozenset[str]
    problems: tuple[str, ...]
    system_calls: frozenset[int]
    raw_helpers: frozenset[str]


def _spelled(node: ast.AST) -> str | None:
    """The name a node reaches: `a.name`, `name`, or `getattr(a, "name")`."""

    if isinstance(node, ast.Attribute):
        return node.attr
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "getattr":
        if len(node.args) >= 2 and isinstance(node.args[1], ast.Constant):
            return str(node.args[1].value)
    return None


def _constants(tree: ast.Module) -> dict[str, int]:
    """The integer constants of the module's own body that nothing in the file binds twice."""

    bound = Counter(
        node.id
        for node in ast.walk(tree)
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store)
    )
    found: dict[str, int] = {}
    for statement in tree.body:
        if not isinstance(statement, ast.Assign) or len(statement.targets) != 1:
            continue
        target, value = statement.targets[0], statement.value
        pairs = [(target, value)]
        if isinstance(target, ast.Tuple) and isinstance(value, ast.Tuple):
            pairs = list(zip(target.elts, value.elts, strict=False))
        for name, number in pairs:
            if isinstance(name, ast.Name) and bound[name.id] == 1:
                if isinstance(number, ast.Constant) and type(number.value) is int:
                    found[name.id] = number.value
    return found


def _raw_call_helper(
    tree: ast.Module, parents: dict[ast.AST, ast.AST], binding: ast.AST, bound: str
) -> tuple[str, frozenset[int]] | None:
    """The function holding the one audited raw-call shape, and the numbers that reach it.

    The shape is a function of the module's body that takes the number first, passes exactly that
    parameter to the kernel, and is only ever called with a constant of the module. `None` for
    anything else.
    """

    # CRITICAL: `syscall` takes any number, so listing it as a symbol would admit every system call.
    # What is audited is the set of numbers that can reach it: a shape whose numbers cannot be read
    # here stays a problem. Do not loosen this to "the helper's name is known".
    function: ast.AST | None = binding
    while function is not None and not isinstance(function, ast.FunctionDef):
        function = parents.get(function)
    if function is None or parents.get(function) is not tree or not function.args.args:
        return None
    number = function.args.args[0].arg
    for node in ast.walk(function):
        if not isinstance(node, ast.Name):
            continue
        if node.id == number and not isinstance(node.ctx, ast.Load):
            return None
        if node.id == bound and isinstance(node.ctx, ast.Load):
            use = parents[node]
            if isinstance(use, ast.Attribute) and use.attr in ("argtypes", "restype"):
                if isinstance(use.ctx, ast.Store):
                    continue
            if isinstance(use, ast.Call) and use.func is node and use.args:
                first = use.args[0]
                if isinstance(first, ast.Name) and first.id == number:
                    continue
            return None
    constants = _constants(tree)
    numbers: set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and node.id == function.name:
            call = parents[node]
            if not (isinstance(call, ast.Call) and call.func is node and call.args):
                return None
            first = call.args[0]
            if not (isinstance(first, ast.Name) and first.id in constants):
                return None
            numbers.add(constants[first.id])
    return function.name, frozenset(numbers)


def scan(source: str) -> NativeUse:
    tree = ast.parse(source)
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    handles: set[str] = set()
    symbols: set[str] = set()
    structures: set[str] = set()
    system_calls: set[int] = set()
    raw_helpers: set[str] = set()
    problems: list[str] = []
    loads = 0
    for node in ast.walk(tree):
        spelled = _spelled(node)
        if spelled == "syscall":
            problems.append("raw system call")
        if spelled in _LOADERS:
            call = parents.get(node)
            holder = parents.get(call) if call is not None else None
            # `CDLL(...)["name"]` takes one function; `CDLL(...)` alone takes the whole library.
            one: str | None = None
            if isinstance(holder, ast.Subscript) and holder.value is call:
                key = holder.slice
                if isinstance(key, ast.Constant) and isinstance(key.value, str):
                    one = key.value
                holder = parents.get(holder) if one is not None else None
            if (
                isinstance(call, ast.Call)
                and ast.unparse(call) == _OWN_LIBC
                and isinstance(holder, ast.Assign)
                and len(holder.targets) == 1
                and isinstance(holder.targets[0], ast.Name)
            ):
                loads += 1
                if one is None:
                    handles.add(holder.targets[0].id)
                elif one != "syscall":
                    symbols.add(one)
                else:
                    helper = _raw_call_helper(tree, parents, holder, holder.targets[0].id)
                    if helper is None:
                        problems.append("raw system call")
                    else:
                        raw_helpers.add(helper[0])
                        system_calls.update(helper[1])
            else:
                problems.append("unaudited library load")
        if isinstance(node, ast.ClassDef):
            if any(_spelled(base) in _STRUCTURE_BASES for base in node.bases):
                structures.add(node.name)
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and node.id in handles:
            use = parents.get(node)
            if isinstance(use, ast.Attribute) and use.value is node:
                symbols.add(use.attr)
            else:
                # A handle passed on could take any symbol out of this scan's sight.
                problems.append("library handle leaves its module scan")
    return NativeUse(
        loads,
        frozenset(symbols),
        frozenset(structures),
        tuple(problems),
        frozenset(system_calls),
        frozenset(raw_helpers),
    )


def _package_sources() -> dict[str, str]:
    paths = [ROOT / "__init__.py", *sorted(PACKAGE.rglob("*.py"))]
    return {
        path.relative_to(PACKAGE if path.is_relative_to(PACKAGE) else ROOT).as_posix(): (
            path.read_text(encoding="utf-8")
        )
        for path in paths
    }


def _package_uses() -> dict[str, NativeUse]:
    return {name: scan(source) for name, source in _package_sources().items()}


def _names(source: str) -> set[str]:
    """Every name a module reaches or imports."""

    found: set[str] = set()
    for node in ast.walk(ast.parse(source)):
        name = node.name if isinstance(node, ast.alias) else _spelled(node)
        if name is not None:
            found.add(name)
    return found


def test_every_library_load_and_libc_symbol_is_audited() -> None:
    uses = _package_uses()

    assert {name: use.problems for name, use in uses.items() if use.problems} == {}
    assert {name: set(use.symbols) for name, use in uses.items() if use.loads} == {
        name: set(rows) for name, rows in VERIFIED_CALLS.items()
    }
    assert {name: set(use.system_calls) for name, use in uses.items() if use.raw_helpers} == {
        name: set(rows) for name, rows in VERIFIED_SYSTEM_CALLS.items()
    }


def test_no_other_module_reaches_a_raw_call_helper() -> None:
    sources = _package_sources()
    helpers = {name: scan(source).raw_helpers for name, source in sources.items()}

    assert any(helpers.values())
    assert [
        (owner, helper, name)
        for owner, owned in helpers.items()
        for helper in owned
        for name, source in sources.items()
        if name != owner and helper in _names(source)
    ] == []


def test_every_structure_in_the_posix_modules_is_listed() -> None:
    found = {
        name: set(use.structures)
        for name, use in _package_uses().items()
        if use.structures and (use.loads or Path(name).name.startswith("posix_"))
    }

    assert found == {name: set(rows) for name, rows in VERIFIED_STRUCTURES.items()}


def test_every_listed_row_is_verified_on_each_linux_architecture() -> None:
    assert LINUX_ARCHITECTURES
    listed = [archs for rows in VERIFIED_CALLS.values() for _, archs in rows.values()]
    listed += [archs for rows in VERIFIED_SYSTEM_CALLS.values() for _, archs in rows.values()]
    listed += [archs for rows in VERIFIED_STRUCTURES.values() for archs in rows.values()]

    assert listed and all(LINUX_ARCHITECTURES <= archs for archs in listed)


def test_the_scan_reports_what_it_exists_to_catch() -> None:
    use = scan(
        "import ctypes\n"
        "class Layout(ctypes.Structure):\n"
        "    pass\n"
        "def call(other):\n"
        "    libc = ctypes.CDLL(None, use_errno=True)\n"
        "    libc.syscall(1)\n"
        "    other(libc)\n"
        "    ctypes.CDLL('libm.so.6')\n"
    )

    assert use.symbols == {"syscall"}
    assert use.structures == {"Layout"}
    assert sorted(use.problems) == [
        "library handle leaves its module scan",
        "raw system call",
        "unaudited library load",
    ]


def test_the_scan_admits_one_raw_call_shape_and_nothing_wider() -> None:
    audited = (
        "import ctypes\n"
        "_OPEN = 434\n"
        "def _raw(number, *arguments):\n"
        "    call = ctypes.CDLL(None, use_errno=True)['syscall']\n"
        "    call.restype = ctypes.c_long\n"
        "    return call(number, *arguments)\n"
        "def open_it(pid):\n"
        "    return _raw(_OPEN, pid)\n"
        "def seal(name):\n"
        "    call = ctypes.CDLL(None, use_errno=True)['memfd_create']\n"
        "    return call(name, 0)\n"
    )
    use = scan(audited)

    assert use.problems == ()
    assert use.system_calls == {434}
    assert use.symbols == {"memfd_create"}
    assert use.raw_helpers == {"_raw"}
    for widened in (
        audited + "def any_call(number):\n    return _raw(number)\n",
        audited + "def unnamed():\n    return _raw(1)\n",
        audited + "handed = _raw\n",
        audited.replace("_OPEN = 434\n", "_OPEN = 434\n_OPEN = 1\n"),
        audited.replace("call(number, *arguments)", "call(1, *arguments)"),
    ):
        assert scan(widened).problems == ("raw system call",), widened
    computed = audited.replace("['memfd_create']", "[name]")
    assert scan(computed).problems == ("unaudited library load",)
