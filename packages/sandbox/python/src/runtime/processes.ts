// Processes for programs (7.2). The interpreter cannot start one, so the one
// program the sandbox has, its own Python, is run in place: `subprocess.Popen`
// of `sys.executable` (or `python`, `python3`) runs the child's `-c`, `-m` or
// script in this interpreter, in a `__main__` of its own, with its own
// arguments, working directory, environment and standard streams, and gives
// back its exit status and output as a process would.
//
// The child shares the interpreter: modules it imports are dropped when it
// ends, but changes it makes to modules the parent had imported stay. Any
// other program is not found, as on a system where it is not installed; under
// `shell=True` that is the shell's status 127.

/**
 * The Python half: a module whose `install()` replaces `subprocess.Popen`,
 * which `run`, `call`, `check_call` and `check_output` use.
 */
export const PROCESSES_MODULE: string = String.raw`
import errno
import io
import os
import shlex
import subprocess
import sys
import types

_PYTHONS = {'python', 'python3', 'python3.14'}
_SHELL_OPERATORS = set('|&;<>()$\x60*?[]#~{}\n')
_EXPANDED_IN_DOUBLE_QUOTES = set('$\x60')
_FLAGS_WITHOUT_VALUE = set('bBdEhiIOPqsSuvVx')
_FLAGS_SUPPORTED = set('bBEIOPqsSu')
_next_pid = 1000


def _has_shell_syntax(command):
    """Whether the command needs more of a shell than splitting it into words."""
    quote = None
    escaped = False
    for character in command:
        if escaped:
            escaped = False
        elif quote == "'":
            if character == "'":
                quote = None
        elif character == '\\':
            escaped = True
        elif quote == '"':
            if character == '"':
                quote = None
            elif character in _EXPANDED_IN_DOUBLE_QUOTES:
                return True
        elif character in '"\'':
            quote = character
        elif character in _SHELL_OPERATORS:
            return True
    return False


def _is_python(program):
    return program == sys.executable or os.path.basename(program) in _PYTHONS


class _ChildExit(BaseException):
    def __init__(self, status):
        self.status = status


def _exit_status(code, stderr):
    if code is None:
        return 0
    if isinstance(code, int):
        return code & 0xFF
    print(code, file=stderr)
    return 1


def _parse(arguments):
    """Python's command line: (options, kind, target, rest), or an error message."""
    options = {'warnings': [], 'x': []}
    index = 0
    while index < len(arguments):
        argument = arguments[index]
        if argument == '-' or not argument.startswith('-'):
            return options, ('stdin' if argument == '-' else 'script'), argument, arguments[index + 1:]
        if argument == '--':
            index += 1
            if index == len(arguments):
                return options, 'stdin', '-', []
            return options, 'script', arguments[index], arguments[index + 1:]
        letters = argument[1:]
        position = 0
        while position < len(letters):
            letter = letters[position]
            value = letters[position + 1:]
            if letter in 'cmWX':
                if not value:
                    index += 1
                    if index == len(arguments):
                        return f'Argument expected for the -{letter} option'
                    value = arguments[index]
                if letter == 'c':
                    return options, 'code', value, arguments[index + 1:]
                if letter == 'm':
                    return options, 'module', value, arguments[index + 1:]
                options['warnings' if letter == 'W' else 'x'].append(value)
                break
            if letter not in _FLAGS_WITHOUT_VALUE:
                return f'Unknown option: -{letter}'
            if letter not in _FLAGS_SUPPORTED:
                return f'the sandbox runs Python in place, without the -{letter} option'
            position += 1
        index += 1
    return options, 'stdin', '-', []


def _run_child(arguments, cwd, env, stdin_bytes, stdout, stderr):
    """Runs the child in place and returns its exit status. stdout and stderr are binary sinks."""
    import runpy
    import warnings
    out = io.TextIOWrapper(stdout, encoding='utf-8', errors='backslashreplace', line_buffering=True, write_through=True)
    err = io.TextIOWrapper(stderr, encoding='utf-8', errors='backslashreplace', line_buffering=True, write_through=True)
    parsed = _parse(arguments)
    if isinstance(parsed, str):
        err.write(f'{parsed}\n')
        err.flush()
        return 2
    options, kind, target, rest = parsed
    saved = {
        'argv': sys.argv, 'path': list(sys.path), 'modules': dict(sys.modules),
        'streams': (sys.stdin, sys.stdout, sys.stderr), 'environ': dict(os.environ),
        'cwd': os.getcwd(), 'filters': list(warnings.filters), 'exit': os._exit,
    }

    def child_exit(status):
        raise _ChildExit(status)

    status = 0
    try:
        if cwd is not None:
            os.chdir(cwd)
        if env is not None:
            os.environ.clear()
            os.environ.update(env)
        sys.stdin = io.TextIOWrapper(io.BytesIO(stdin_bytes), encoding='utf-8', errors='surrogateescape')
        sys.stdout, sys.stderr = out, err
        os._exit = child_exit
        for option in options['warnings']:
            warnings._setoption(option)
        main = types.ModuleType('__main__')
        sys.modules['__main__'] = main
        if kind == 'code':
            sys.argv = ['-c', *rest]
            sys.path.insert(0, '')
            exec(compile(target, '<string>', 'exec'), main.__dict__)
        elif kind == 'module':
            sys.argv = [target, *rest]
            sys.path.insert(0, os.getcwd())
            runpy._run_module_as_main(target, alter_argv=True)
        elif kind == 'script':
            sys.argv = [target, *rest]
            sys.path.insert(0, os.path.dirname(os.path.abspath(target)))
            runpy.run_path(target, run_name='__main__')
        else:
            sys.argv = ['-', *rest]
            sys.path.insert(0, '')
            exec(compile(sys.stdin.read(), '<stdin>', 'exec'), main.__dict__)
    except SystemExit as exit:
        status = _exit_status(exit.code, err)
    except _ChildExit as exit:
        status = exit.status & 0xFF
    except KeyboardInterrupt:
        raise
    except BaseException as error:
        import traceback
        traceback.print_exception(error, file=err)
        status = 1
    finally:
        for stream in (out, err):
            try:
                stream.flush()
            except Exception:
                pass
        os._exit = saved['exit']
        sys.stdin, sys.stdout, sys.stderr = saved['streams']
        sys.argv = saved['argv']
        sys.path[:] = saved['path']
        for name in [name for name in sys.modules if name not in saved['modules']]:
            del sys.modules[name]
        sys.modules.update(saved['modules'])
        os.environ.clear()
        os.environ.update(saved['environ'])
        os.chdir(saved['cwd'])
        warnings.filters[:] = saved['filters']
        warnings._filters_mutated()
    return status


class _Sink(io.RawIOBase):
    """A binary sink for one of the child's output streams."""

    def __init__(self, target, parent, merged=None):
        super().__init__()
        self.collected = io.BytesIO() if target == subprocess.PIPE else None
        self.target = target
        self.parent = parent
        self.merged = merged

    def writable(self):
        return True

    def write(self, data):
        data = bytes(data)
        if self.merged is not None:
            return self.merged.write(data)
        if self.collected is not None:
            self.collected.write(data)
        elif self.target is None:
            self.parent.flush()
            buffer = getattr(self.parent, 'buffer', None)
            if buffer is not None:
                buffer.write(data)
                buffer.flush()
            else:
                self.parent.write(data.decode('utf-8', 'backslashreplace'))
        elif self.target == subprocess.DEVNULL:
            pass
        elif isinstance(self.target, int):
            os.write(self.target, data)
        else:
            if isinstance(self.target, io.TextIOBase):
                self.target.write(data.decode(getattr(self.target, 'encoding', None) or 'utf-8', 'backslashreplace'))
            else:
                self.target.write(data)
            self.target.flush()
        return len(data)


class _PendingInput(io.BytesIO):
    """A child's stdin pipe: the child runs once it is closed, or the parent waits."""

    def __init__(self, process):
        super().__init__()
        self._process = process

    def close(self):
        if not self.closed:
            data = self.getvalue()
            super().close()
            self._process._start(data)


class Popen:
    def __init__(self, args, bufsize=-1, executable=None, stdin=None, stdout=None, stderr=None,
                 preexec_fn=None, close_fds=True, shell=False, cwd=None, env=None, universal_newlines=None,
                 startupinfo=None, creationflags=0, restore_signals=True, start_new_session=False,
                 pass_fds=(), *, user=None, group=None, extra_groups=None, encoding=None, errors=None,
                 text=None, umask=-1, pipesize=-1, process_group=None):
        global _next_pid
        if text is not None and universal_newlines is not None and bool(universal_newlines) != bool(text):
            raise subprocess.SubprocessError('Cannot disambiguate when both text and universal_newlines are supplied but different. Pass one or the other.')
        self.args = args
        self.returncode = None
        self.stdin = self.stdout = self.stderr = None
        self.encoding = encoding
        self.errors = errors
        self.text_mode = bool(encoding or errors or text or universal_newlines)
        self._stdout_target, self._stderr_target = stdout, stderr
        self._cwd = None if cwd is None else os.fsdecode(cwd)
        self._env = None if env is None else {os.fsdecode(k): os.fsdecode(v) for k, v in env.items()}
        self._command = self._resolve(args, executable, shell)
        _next_pid += 1
        self.pid = _next_pid
        if isinstance(self._command, str):
            self._start(b'')
            return
        if stdin == subprocess.PIPE:
            self.stdin = _PendingInput(self)
            if self.text_mode:
                self.stdin = io.TextIOWrapper(self.stdin, encoding=encoding or 'utf-8', errors=errors or 'strict', write_through=True)
            return
        if stdin is None or stdin == subprocess.DEVNULL:
            data = b''
        elif isinstance(stdin, int):
            data = b''.join(iter(lambda: os.read(stdin, 65536), b''))
        else:
            data = stdin.read()
            data = data.encode() if isinstance(data, str) else data
        self._start(data)

    def _resolve(self, args, executable, shell):
        """The child's arguments after the program, or what the shell says when it cannot run the command."""
        if shell:
            command = args if isinstance(args, str) else ' '.join(os.fsdecode(a) for a in args)
            if _has_shell_syntax(command):
                return '/bin/sh: the sandbox runs one python command, with no shell syntax\n'
            words = shlex.split(command)
            if not words:
                return []
            if not _is_python(words[0]):
                return f'/bin/sh: 1: {words[0]}: not found\n'
            return words[1:]
        argv = [args] if isinstance(args, (str, bytes, os.PathLike)) else list(args)
        argv = [os.fsdecode(a) for a in argv]
        program = os.fsdecode(executable) if executable is not None else argv[0]
        if not _is_python(program):
            raise FileNotFoundError(errno.ENOENT, 'No such file or directory (the sandbox runs no program but its own Python)', program)
        return argv[1:]

    def _start(self, stdin_bytes):
        stdout = _Sink(self._stdout_target, sys.stdout)
        if self._stderr_target == subprocess.STDOUT:
            stderr = _Sink(None, sys.stderr, merged=stdout)
        else:
            stderr = _Sink(self._stderr_target, sys.stderr)
        if isinstance(self._command, str):
            stderr.write(self._command.encode())
            self.returncode = 127
        else:
            self.returncode = _run_child(self._command, self._cwd, self._env, stdin_bytes, stdout, stderr)
        self.stdout = self._readable(stdout.collected)
        self.stderr = self._readable(stderr.collected)

    def _readable(self, collected):
        if collected is None:
            return None
        stream = io.BufferedReader(io.BytesIO(collected.getvalue()))
        if self.text_mode:
            return io.TextIOWrapper(stream, encoding=self.encoding or 'utf-8', errors=self.errors or 'strict')
        return stream

    def _ensure_ran(self):
        if self.returncode is None:
            if self.stdin is not None:
                self.stdin.close()
            else:
                self._start(b'')

    def communicate(self, input=None, timeout=None):
        if input is not None:
            if self.stdin is None:
                raise ValueError('Cannot send input after starting communication')
            self.stdin.write(input)
        self._ensure_ran()
        stdout = self.stdout.read() if self.stdout is not None else None
        stderr = self.stderr.read() if self.stderr is not None else None
        return stdout, stderr

    def wait(self, timeout=None):
        self._ensure_ran()
        return self.returncode

    def poll(self):
        return self.returncode

    def send_signal(self, sig):
        pass

    def terminate(self):
        pass

    def kill(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        for stream in (self.stdout, self.stderr, self.stdin):
            if stream is not None and not stream.closed:
                stream.close()
        self.wait()

    def __repr__(self):
        return f'<Popen: returncode: {self.returncode} args: {self.args!r}>'


def _system(command):
    status = Popen(command, shell=True).wait()
    return status << 8


def install():
    subprocess.Popen = Popen
    os.system = _system
`;
