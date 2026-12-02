#!/usr/bin/env python3
"""The wasmtime host (design P5, 7.3).

Runs the agent component and the workspace realm component built by
`src/components/build.ts`, each in a wasmtime store of its own, and gives each only
what its world in `wit/world.wit` imports:

- the agent: its event log and its project memory (`sql`), the realm through
  this host (`realm`), the secrets it was told to pass (`secrets`), and WASI
  0.2 with wasi:http, which only the agent's egress proxy can reach;
- the realm: its workspace database (`sql`) and WASI 0.2 without wasi:http.
  Neither has a preopened directory, environment variables or sockets.

The databases are SQLite files in the session's directory, opened with the
same settings as on Node (write-ahead log, full synchronisation). There is no
in-memory mode.

Python and its `wasmtime` bindings were chosen over a Rust host because the
bindings are one pinned package (`requirements.txt`, a hash for each of its
six platform wheels) and SQLite is
in Python's standard library: the host builds in seconds, where wasmtime as a
Rust library is a long compile on every machine that builds it.

Usage:

  host.py session --build DIR --dir SESSION_DIR --config FILE --session NAME
                  [--secret VARIABLE]... [--send TEXT]... [--events] [--timings]
  host.py conformance --component FILE --dir DIR [--timings]
  host.py imports --component FILE
"""

import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
import tempfile
import time

import wasmtime
from wasmtime import component as cm

SQL = 'fwa:host/sql@0.1.0'
REALM = 'fwa:host/realm@0.1.0'
SECRETS = 'fwa:host/secrets@0.1.0'
SESSION = 'fwa:host/session@0.1.0'
SERVE = 'fwa:host/serve@0.1.0'
CONFORMANCE = 'fwa:host/conformance@0.1.0'

AGENT_DATABASES = {'session.sqlite', 'facts.sqlite'}
REALM_DATABASES = {'workspace.sqlite'}
CASE_DATABASE = re.compile(r'^case-[0-9]+\.sqlite$')
# Pragmas that name a directory for SQLite's files (see refuse_other_files).
FILE_PRAGMAS = {'temp_store_directory', 'data_store_directory'}


class Timings:
    def __init__(self):
        self.entries = {}
        # Calls into the host, by name: how many, and the seconds spent in the host for them.
        self.calls = {}

    def count(self, name, fn):
        started = time.perf_counter()
        try:
            return fn()
        finally:
            entry = self.calls.setdefault(name, [0, 0.0])
            entry[0] += 1
            entry[1] = round(entry[1] + time.perf_counter() - started, 3)

    def measure(self, name, fn):
        started = time.perf_counter()
        try:
            return fn()
        finally:
            self.entries[name] = round(time.perf_counter() - started, 3)


def load_component(engine, path, timings, name):
    """Compiles a component, or loads what an earlier run compiled from the same bytes.

    The compiled form is kept beside the component, under the hash of its
    bytes, so a rebuilt component is never run from a stale compilation.
    """
    with open(path, 'rb') as file:
        data = file.read()
    digest = hashlib.sha256(data).hexdigest()[:16]
    cached = f'{path}.{digest}.cwasm'
    if os.path.exists(cached):
        return timings.measure(f'{name}.load', lambda: cm.Component.deserialize_file(engine, cached))
    component = timings.measure(f'{name}.compile', lambda: cm.Component(engine, data))
    # A file of its own for each process, put in place in one step: two hosts that compile the same
    # component at once each write whole bytes, and a reader never sees a part of them.
    handle, partial = tempfile.mkstemp(dir=os.path.dirname(cached), prefix=os.path.basename(cached) + '.', suffix='.partial')
    try:
        with os.fdopen(handle, 'wb') as file:
            file.write(component.serialize())
            file.flush()
            os.fsync(file.fileno())
        os.replace(partial, cached)
    except BaseException:
        os.unlink(partial)
        raise
    return component


def record(**fields):
    value = cm.Record()
    for key, item in fields.items():
        setattr(value, key, item)
    return value


def refuse_other_files(action, argument, *_):
    """SQLite's authorizer for every connection a component holds.

    A component runs whole statements, and `ATTACH` (or `VACUUM INTO`, which
    attaches its target) opens any file the host's user can, by any path: a
    realm could read and write the agent's event log, or create files outside
    the session's directory. The names `open` allows are the boundary only
    while no statement can name another file. The pragmas that set where
    temporary and data files go do so for the whole process, every other
    connection included, so they are refused too.
    """
    if action in (sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DETACH):
        return sqlite3.SQLITE_DENY
    if action == sqlite3.SQLITE_PRAGMA and isinstance(argument, str) and argument.lower() in FILE_PRAGMAS:
        return sqlite3.SQLITE_DENY
    return sqlite3.SQLITE_OK


class Databases:
    """The SQLite files one component may open, by name. Each `open` is a new connection."""

    def __init__(self, directory, allowed):
        self.directory = directory
        self.allowed = allowed
        self.connections = []

    def open(self, name):
        if not self.allowed(name):
            return f'this component may not open a database called "{name}"'
        path = os.path.join(self.directory, name)
        try:
            connection = sqlite3.connect(path, autocommit=True, check_same_thread=True)
        except sqlite3.Error as error:
            return f'{name}: {error}'
        # A connection that is not handed out is closed here: nothing else would close it.
        try:
            mode = connection.execute('PRAGMA journal_mode = WAL').fetchone()[0]
            if mode != 'wal':
                connection.close()
                return f'could not put {name} in write-ahead-log mode (got {mode})'
            connection.execute('PRAGMA synchronous = FULL')
            connection.set_authorizer(refuse_other_files)
            # And no attached database at all, whatever the authorizer is asked.
            connection.setlimit(sqlite3.SQLITE_LIMIT_ATTACHED, 0)
        except BaseException as error:
            connection.close()
            if isinstance(error, sqlite3.Error):
                return f'{name}: {error}'
            raise
        self.connections.append(connection)
        return len(self.connections) - 1

    def connection(self, handle):
        if handle < 0 or handle >= len(self.connections):
            raise ValueError(f'no database has the handle {handle}')
        return self.connections[handle]

    def close(self):
        for connection in self.connections:
            connection.close()
        self.connections = []


# The bindings give a variant whose cases have different Python types (here `value`: None, int, float, str
# and bytes) as the plain value, and choose the case from its type.

def to_python(value):
    return value


def to_wit(value):
    if isinstance(value, bool):
        raise TypeError('SQLite returned a boolean')
    if value is None or isinstance(value, (int, float, str, bytes)):
        return value
    if isinstance(value, (bytearray, memoryview)):
        return bytes(value)
    raise TypeError(f'SQLite returned a value of type {type(value).__name__}')


def add_sql(root, databases, timings):
    """The `sql` interface over `databases`. An error is returned to the component, which throws it."""

    def guarded(fn):
        def call(store, *args):
            try:
                return timings.count(f'sql.{fn.__name__}', lambda: fn(*args))
            except (sqlite3.Error, ValueError, TypeError) as error:
                return str(error)
        return call

    def execute(handle, statements):
        databases.connection(handle).executescript(statements)
        return None

    def run(handle, statement, params):
        cursor = databases.connection(handle).execute(statement, [to_python(value) for value in params])
        cursor.fetchall()
        return max(cursor.rowcount, 0)

    def query(handle, statement, params):
        cursor = databases.connection(handle).execute(statement, [to_python(value) for value in params])
        rows = cursor.fetchall()
        columns = [column[0] for column in cursor.description] if cursor.description is not None else []
        return record(columns=columns, values=[[to_wit(value) for value in row] for row in rows])

    with root.add_instance(SQL) as sql:
        sql.add_func('open', lambda store, name: databases.open(name))
        sql.add_func('exec', guarded(execute))
        sql.add_func('run', guarded(run))
        sql.add_func('query', guarded(query))


def wasi_config():
    """Standard error for the component's diagnostics; nothing else of the host."""
    config = wasmtime.WasiConfig()
    config.inherit_stderr()
    return config


class RealmHost:
    """Starts realm components on the workspace database and carries lines to them."""

    def __init__(self, engine, component, directory, timings):
        self.engine = engine
        self.component = component
        self.directory = directory
        self.linker = cm.Linker(engine)
        # WASI 0.2 without wasi:http: the realm's world does not import it, and a realm that did would not link.
        self.linker.add_wasip2()
        self.databases = None
        with self.linker.root() as root:
            add_sql(root, self.database_view(), timings)
        self.running = None

    def database_view(self):
        host = self

        class View:
            def open(self, name):
                return host.databases.open(name)

            def connection(self, handle):
                return host.databases.connection(handle)

        return View()

    def end(self):
        # Crash-only (K1): what the realm did not commit is rolled back when its connections close.
        if self.databases is not None:
            self.databases.close()
        self.databases = None
        self.running = None

    def start(self, options):
        self.end()
        self.databases = Databases(self.directory, lambda name: name in REALM_DATABASES)
        store = wasmtime.Store(self.engine)
        store.set_wasi(wasi_config())
        try:
            instance = self.linker.instantiate(store, self.component)
            serve = instance.get_export_index(store, SERVE)
            start = instance.get_func(store, instance.get_export_index(store, 'start', serve))
            deliver = instance.get_func(store, instance.get_export_index(store, 'deliver', serve))
            self.running = (store, deliver)
            delivery = start(store, options)
            start.post_return(store)
        except wasmtime.WasmtimeError as error:
            self.end()
            return record(messages=[], ended=f'the realm trapped while starting: {first_line(error)}')
        if delivery.ended is not None:
            self.end()
        return delivery

    def send(self, line):
        if self.running is None:
            return record(messages=[], ended='no realm is running')
        store, deliver = self.running
        try:
            delivery = deliver(store, line)
            deliver.post_return(store)
        except wasmtime.WasmtimeError as error:
            self.end()
            return record(messages=[], ended=f'the realm trapped: {first_line(error)}')
        if delivery.ended is not None:
            self.end()
        return delivery

    def kill(self):
        self.end()
        return None


def first_line(error):
    return str(error).strip().splitlines()[0] if str(error).strip() else type(error).__name__


def call(instance, store, interface, name, *args):
    """Calls an exported function and lets it clean up after itself, as the component model asks."""
    index = instance.get_export_index(store, interface)
    func = instance.get_func(store, instance.get_export_index(store, name, index))
    if func is None:
        raise RuntimeError(f'the component does not export {interface}#{name}')
    result = func(store, *args)
    func.post_return(store)
    return result


def unwrap(result, what):
    """A `result<T, string>` whose two cases the bindings give as a tagged variant (T is text too)."""
    if not isinstance(result, cm.Variant):
        raise RuntimeError(f'{what}: the component answered {result!r}, not a result')
    if result.tag == 'ok':
        return result.payload
    raise RuntimeError(f'{what}: {result.payload}')


def unwrap_unit(result, what):
    """A `result<_, string>`: the bindings give nothing for success and the text of an error."""
    if result is None:
        return None
    raise RuntimeError(f'{what}: {result}')


def engine():
    config = wasmtime.Config()
    return wasmtime.Engine(config)


def run_session(arguments):
    timings = Timings()
    build = arguments.build
    with open(arguments.config, encoding='utf-8') as file:
        config_text = file.read()
    with open(os.path.join(build, 'self.json'), encoding='utf-8') as file:
        self_bundle = file.read()
    with open(os.path.join(build, 'pyodide-lock.json'), encoding='utf-8') as file:
        pyodide_lock = file.read()
    os.makedirs(os.path.join(arguments.dir, 'workspace'), exist_ok=True)

    shared = engine()
    agent_component = load_component(shared, os.path.join(build, 'agent.wasm'), timings, 'agent')
    realm_component = load_component(shared, os.path.join(build, 'realm.wasm'), timings, 'realm')
    realm = RealmHost(shared, realm_component, os.path.join(arguments.dir, 'workspace'), timings)

    # Only the variables named on the command line are passed, and only to the agent's egress proxy (24.3).
    secrets = {name: os.environ[name] for name in arguments.secret}

    linker = cm.Linker(shared)
    linker.add_wasip2()
    linker.add_wasi_http()
    databases = Databases(arguments.dir, lambda name: name in AGENT_DATABASES)
    with linker.root() as root:
        add_sql(root, databases, timings)
        with root.add_instance(REALM) as channel:
            channel.add_func('start', lambda store, options: timings.count('realm.start', lambda: realm.start(options)))
            channel.add_func('send', lambda store, line: timings.count('realm.send', lambda: realm.send(line)))
            channel.add_func('kill', lambda store: realm.kill())
        with root.add_instance(SECRETS) as given:
            given.add_func('get', lambda store, variable: secrets.get(variable))

    store = wasmtime.Store(shared)
    store.set_wasi(wasi_config())
    # The agent alone has outbound HTTP; its egress proxy is the only code in it that holds the way out.
    store.set_wasi_http()
    instance = timings.measure('agent.instantiate', lambda: linker.instantiate(store, agent_component))
    opening = record(**{'session': arguments.session, 'config': config_text, 'self-bundle': self_bundle, 'pyodide-lock': pyodide_lock})
    out = sys.stdout
    try:
        timings.measure('session.open', lambda: unwrap_unit(call(instance, store, SESSION, 'open', opening), 'session open'))
        for index, text in enumerate(arguments.send):
            reason = timings.measure(f'session.send.{index}', lambda: unwrap(call(instance, store, SESSION, 'send', text), 'session send'))
            out.write(json.dumps({'stopped': reason}) + '\n')
        if arguments.events:
            for line in call(instance, store, SESSION, 'events', 0):
                out.write(json.dumps({'event': json.loads(line)}) + '\n')
    finally:
        realm.end()
        databases.close()
    if arguments.timings:
        out.write(json.dumps({'timings': timings.entries, 'calls': timings.calls}) + '\n')
    out.flush()


def run_conformance(arguments):
    timings = Timings()
    shared = engine()
    component = load_component(shared, arguments.component, timings, 'conformance')
    os.makedirs(arguments.dir, exist_ok=True)
    databases = Databases(arguments.dir, lambda name: CASE_DATABASE.match(name) is not None)
    linker = cm.Linker(shared)
    linker.add_wasip2()
    with linker.root() as root:
        add_sql(root, databases, timings)
    store = wasmtime.Store(shared)
    store.set_wasi(wasi_config())
    instance = timings.measure('conformance.instantiate', lambda: linker.instantiate(store, component))
    names = call(instance, store, CONFORMANCE, 'names')
    out = sys.stdout
    for index, name in enumerate(names):
        started = time.perf_counter()
        outcome = call(instance, store, CONFORMANCE, 'run', index)
        entry = {'name': name, 'passed': outcome is None, 'seconds': round(time.perf_counter() - started, 3)}
        if outcome is not None:
            entry['error'] = outcome
        out.write(json.dumps(entry) + '\n')
        out.flush()
    databases.close()
    if arguments.timings:
        out.write(json.dumps({'timings': timings.entries}) + '\n')


def run_imports(arguments):
    """The names a component imports, one JSON string per line: what it could be given, by any host."""
    shared = engine()
    with open(arguments.component, 'rb') as file:
        component = cm.Component(shared, file.read())
    for name in sorted(component.type.imports(shared).keys()):
        sys.stdout.write(json.dumps(name) + '\n')


def main():
    parser = argparse.ArgumentParser(description='Runs the agent and its workspace realm as WebAssembly components under wasmtime.')
    commands = parser.add_subparsers(dest='command', required=True)
    session = commands.add_parser('session')
    session.add_argument('--build', required=True, help='the directory the build wrote')
    session.add_argument('--dir', required=True, help="the session's directory: its databases live here")
    session.add_argument('--config', required=True)
    session.add_argument('--session', required=True)
    session.add_argument('--secret', action='append', default=[], help='an environment variable the egress proxy may read')
    session.add_argument('--send', action='append', default=[], help='a message for the main agent; each runs to the end of its turn')
    session.add_argument('--events', action='store_true', help="print the main agent's events at the end")
    session.add_argument('--timings', action='store_true')
    conformance = commands.add_parser('conformance')
    conformance.add_argument('--component', required=True)
    conformance.add_argument('--dir', required=True)
    conformance.add_argument('--timings', action='store_true')
    imports = commands.add_parser('imports')
    imports.add_argument('--component', required=True)
    arguments = parser.parse_args()
    if arguments.command == 'session':
        # A secret named on the command line and not set is refused before anything starts, not left out (24.3).
        unset = [name for name in arguments.secret if name not in os.environ]
        if unset:
            parser.error(f"--secret names a variable that is not set: {', '.join(unset)}")
        run_session(arguments)
    elif arguments.command == 'conformance':
        run_conformance(arguments)
    else:
        run_imports(arguments)


if __name__ == '__main__':
    main()
