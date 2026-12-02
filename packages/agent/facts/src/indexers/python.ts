// The Python indexer (22.7, D35): a fixed program that runs in the sandbox's
// Python interpreter and parses one file at a time with Python's own `ast`
// module. It says what the file defines, imports, calls and mentions.
//
// It reads nothing but the text it is given, so what it says depends on that
// text and the file's path alone (D34). A relative import is written as the
// path its text names (`from .m import x` is `m.py` beside the file; with no
// module, `from . import x` is `x.py`); an absolute import is kept as the
// module's name. No other file is looked at.
//
// The program talks to its host through one function, `__fwa_host__`: it hands
// over what it has to say (first its version, then the output for each file)
// and receives the next file as JSON, or the empty string when there is none.
// What it says is parsed on the agent side with `indexerOutputCodec`.

import { PYTHON_INDEXER_REVISION } from '../pure/indexing.ts';

export const PYTHON_INDEXER_PROGRAM: string =
  `REVISION = ${JSON.stringify(PYTHON_INDEXER_REVISION)}\n` +
  String.raw`
import ast
import json
import sys

host = __fwa_host__

SCOPELESS = (ast.If, ast.Try, ast.TryStar, ast.With, ast.AsyncWith, ast.For, ast.AsyncFor, ast.While)
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)


def usable(name):
    """A name the agent side accepts as a symbol. A qualified name is two of these and a dot."""
    return 1 <= len(name) <= 250 and not any(ord(c) < 32 or ord(c) == 127 for c in name)


def relative(level, module):
    parts = [".."] * (level - 1)
    if module is None:
        parts.append("__init__.py")
        return {"kind": "Relative", "path": "/".join(parts)}
    parts.extend(module.split("."))
    return {"kind": "Relative", "path": "/".join(parts) + ".py"}


def imports_of(node):
    """The (local name or None, target) pairs of one import statement."""
    found = []
    if isinstance(node, ast.Import):
        for alias in node.names:
            found.append((alias.asname or alias.name.split(".")[0], {"kind": "Module", "name": alias.name}))
        return found
    for alias in node.names:
        star = alias.name == "*"
        if node.level > 0:
            target = relative(node.level, node.module if node.module is not None else (None if star else alias.name))
        else:
            target = {"kind": "Module", "name": node.module}
        found.append((None if star else (alias.asname or alias.name), target))
    return found


def target_names(target, out):
    if isinstance(target, ast.Name):
        out.append(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for element in target.elts:
            target_names(element, out)
    elif isinstance(target, ast.Starred):
        target_names(target.value, out)


def index(path, text):
    try:
        tree = ast.parse(text, filename=path)
    except SyntaxError as error:
        return {"kind": "Unparsable", "detail": "line %s: %s" % (error.lineno, error.msg)}
    except ValueError as error:
        return {"kind": "Unparsable", "detail": str(error)}

    items = []
    defined = set()
    bindings = {}  # the local name of an import, to what it imports from
    definitions = []  # (name, nodes, klass): the parts of the tree that belong to one symbol
    loose = []  # top-level code that belongs to no symbol

    def define(name):
        if not usable(name):
            return False
        if name not in defined:
            defined.add(name)
            items.append({"kind": "Defines", "symbol": name})
        return True

    def klass_body(node):
        klass = node.name
        # What is written on the class itself belongs to the class; each named member is its own symbol.
        own = list(node.decorator_list) + list(node.bases) + [keyword.value for keyword in node.keywords]
        definitions.append((klass, own, None))
        for member in node.body:
            names = []
            parts = []
            if isinstance(member, FUNCTIONS):
                names.append(member.name)
                parts.append(member)
            elif isinstance(member, ast.Assign):
                for target in member.targets:
                    target_names(target, names)
                parts.append(member.value)
            elif isinstance(member, ast.AnnAssign) and isinstance(member.target, ast.Name):
                names.append(member.target.id)
                parts.append(member.annotation)
                if member.value is not None:
                    parts.append(member.value)
            if not names:
                own.append(member)
                continue
            for short in names:
                full = klass + "." + short
                if not usable(short) or not define(full):
                    continue
                items.append({"kind": "Member", "symbol": full, "of": klass})
                definitions.append((full, parts, klass))

    def top(body):
        for node in body:
            # A definition whose name is not a usable symbol is code of no symbol: what it imports is still recorded.
            if isinstance(node, FUNCTIONS):
                if define(node.name):
                    definitions.append((node.name, [node], None))
                else:
                    loose.append(node)
            elif isinstance(node, ast.ClassDef):
                if define(node.name):
                    klass_body(node)
                else:
                    loose.append(node)
            elif isinstance(node, (ast.Import, ast.ImportFrom)):
                for bound, target in imports_of(node):
                    items.append({"kind": "Imports", "target": target})
                    if bound is not None:
                        bindings[bound] = target
            elif isinstance(node, ast.Assign):
                names = []
                for target in node.targets:
                    target_names(target, names)
                usable_names = [name for name in names if define(name)]
                if len(node.targets) == 1 and isinstance(node.targets[0], ast.Name) and usable_names:
                    definitions.append((usable_names[0], [node.value], None))
                else:
                    loose.append(node.value)
            elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
                if define(node.target.id):
                    definitions.append((node.target.id, [node.annotation] + ([node.value] if node.value is not None else []), None))
                else:
                    loose.append(node)
            elif isinstance(node, SCOPELESS):
                # These statements make no scope: what they define is defined by the module.
                for field in ("body", "orelse", "finalbody"):
                    top(getattr(node, field, []))
                for handler in getattr(node, "handlers", []):
                    top(handler.body)
            else:
                loose.append(node)

    top(tree.body)

    def scan(name, nodes, klass):
        # Every name bound anywhere inside the definition is taken to be the local one wherever it
        # appears in the definition: a fact that might be about a local is not stated.
        local = set()
        outer = set()
        for root in nodes:
            for node in ast.walk(root):
                if isinstance(node, ast.Name):
                    if isinstance(node.ctx, (ast.Store, ast.Del)):
                        local.add(node.id)
                elif isinstance(node, ast.arg):
                    local.add(node.arg)
                elif isinstance(node, FUNCTIONS + (ast.ClassDef,)):
                    if node is not root:
                        local.add(node.name)
                elif isinstance(node, (ast.Global, ast.Nonlocal)):
                    outer.update(node.names)
                elif isinstance(node, (ast.Import, ast.ImportFrom)):
                    for bound, _target in imports_of(node):
                        if bound is not None:
                            local.add(bound)
                elif isinstance(node, ast.ExceptHandler):
                    if node.name is not None:
                        local.add(node.name)
                elif isinstance(node, (ast.MatchAs, ast.MatchStar)):
                    if node.name is not None:
                        local.add(node.name)
                elif isinstance(node, ast.MatchMapping):
                    if node.rest is not None:
                        local.add(node.rest)
        local -= outer

        def note(ident, is_call):
            if ident in local:
                return
            if ident in defined:
                if is_call:
                    items.append({"kind": "Calls", "from": name, "to": ident})
                elif ident != name:
                    items.append({"kind": "References", "from": name, "to": ident})
                return
            target = bindings.get(ident)
            if target is not None:
                items.append({"kind": "Uses", "from": name, "target": target})

        def callee(func):
            """True when the callee was understood as a whole and need not be looked into."""
            if isinstance(func, ast.Name):
                note(func.id, True)
                return True
            if not (isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name)):
                return False
            base = func.value.id
            if base in ("self", "cls") and klass is not None:
                mine = klass + "." + func.attr
                if mine in defined:
                    items.append({"kind": "Calls", "from": name, "to": mine})
                return True
            if base not in local:
                qualified = base + "." + func.attr
                if qualified in defined:
                    items.append({"kind": "Calls", "from": name, "to": qualified})
                    return True
            return False

        def visit(node):
            if isinstance(node, ast.Call):
                if not callee(node.func):
                    visit(node.func)
                for argument in node.args:
                    visit(argument)
                for keyword in node.keywords:
                    visit(keyword.value)
                return
            if isinstance(node, ast.Name):
                if isinstance(node.ctx, ast.Load):
                    note(node.id, False)
                return
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                for _bound, target in imports_of(node):
                    items.append({"kind": "Imports", "target": target})
                    items.append({"kind": "Uses", "from": name, "target": target})
                return
            for child in ast.iter_child_nodes(node):
                visit(child)

        for root in nodes:
            visit(root)

    for name, nodes, klass in definitions:
        scan(name, nodes, klass)
    # Code that belongs to no symbol: only what it imports is recorded.
    for root in loose:
        for node in ast.walk(root):
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                for _bound, target in imports_of(node):
                    items.append({"kind": "Imports", "target": target})

    return {"kind": "Parsed", "items": items}


message = REVISION + "+py" + ".".join(str(part) for part in sys.version_info[:3])
while True:
    job = host(message)
    if job == "":
        break
    file = json.loads(job)
    try:
        output = index(file["path"], file["text"])
    except Exception as error:
        output = {"kind": "Failed", "detail": "%s: %s" % (type(error).__name__, error)}
    message = json.dumps(output)
`;
