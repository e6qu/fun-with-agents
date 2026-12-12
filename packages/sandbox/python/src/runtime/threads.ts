// Threads for programs, on the one thread the interpreter has (7.2). The
// interpreter is built without threads, so `_thread` is replaced by this
// module: each thread is a Python call stack of its own, switched by
// WebAssembly stack switching (JSPI) through Pyodide's `run_sync`. A thread
// runs until it waits (a lock, an event, a join, a queue, a sleep), and only
// then does another run: no thread is preempted.
//
// A waiting thread is suspended on a future of its own, which the thread that
// wakes it resolves directly, not through asyncio. So a switch is a promise
// resolved, and happens in a microtask: the program never gives the host's
// thread back before it ends (D4). When no thread can run, the one whose
// timeout ends first is woken and waits out the rest itself, holding the
// host's thread; with no timeout left, the waits can never end, and the wait
// that would hang is failed.
//
// A thread hands over once its function has returned and its failure, if
// any, has been reported: outside it and with the run's interrupt held off,
// so the hand-over runs none of the program's code. A limit hit while a
// thread runs unwinds that thread, and the hand-over then reaches the main
// thread, which ends the run.
//
// On a host without stack switching the module is not installed, and starting
// a thread fails as it does in Pyodide.

/** The JavaScript half of the switch, which the Python half is given at install. */
export interface ThreadSwitch {
  /**
   * Starts a thread: `body` runs on a stack of its own once the current thread
   * waits or ends, and `finish` once `body` has, however it ended.
   */
  readonly start: (body: PromisingCallable, finish: Callable) => void;
}

export interface Callable {
  (): unknown;
  readonly destroy: () => void;
}

export interface PromisingCallable extends Callable {
  readonly callPromising: () => Promise<unknown>;
}

export interface ThreadSwitchControl {
  readonly threadSwitch: ThreadSwitch;
  /** Whether a thread is handing over, which the run's interrupt must not cut short. */
  readonly handingOver: () => boolean;
}

/**
 * Whether Pyodide will switch WebAssembly stacks here, which threads need. It
 * decides as Pyodide does: the host must also compile WebAssembly from bytes,
 * which Cloudflare refuses although it has `WebAssembly.Suspending`.
 */
export function stackSwitching(): boolean {
  const api: unknown = Reflect.get(globalThis, 'WebAssembly');
  if (typeof api !== 'object' || api === null || typeof Reflect.get(api, 'Suspending') !== 'function') return false;
  const moduleConstructor: unknown = Reflect.get(api, 'Module');
  if (typeof moduleConstructor !== 'function') return false;
  try {
    Reflect.construct(moduleConstructor, [new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])]);
    return true;
  } catch {
    return false;
  }
}

/**
 * The switch for one run. A thread that fails outside Python's own handling
 * (the interpreter aborting) is passed to `failed`; the first such failure is
 * the run's.
 */
export function createThreadSwitch(failed: (cause: unknown) => void): ThreadSwitchControl {
  let handingOver = false;
  const threadSwitch: ThreadSwitch = {
    start: (body, finish) => {
      const handOver = (): void => {
        handingOver = true;
        try {
          finish();
        } catch (cause) {
          failed(cause);
        } finally {
          handingOver = false;
          body.destroy();
          finish.destroy();
        }
      };
      body.callPromising().then(handOver, (cause: unknown) => {
        failed(cause);
        handOver();
      });
    },
  };
  return { threadSwitch, handingOver: () => handingOver };
}

/**
 * The Python half: a module that replaces `_thread`. `install(switch)` puts
 * it in place of the interpreter's own, in `threading`, `queue` and `time`,
 * which Pyodide has imported before any program runs. `closed` is set once
 * the program has ended: a thread woken after that never runs again.
 */
export const THREADS_MODULE: string = String.raw`
import _thread as _native
import os
import sys
import time as _time
from collections import deque as _deque
from pyodide.ffi import create_proxy as _create_proxy, run_sync as _run_sync

_MAIN = _native.get_ident()
_switch = None
_current = _MAIN
_last_ident = _MAIN
closed = False
_exit_status = None
_os_exit = os._exit
# Threads that will run again without being woken, other than the current one.
_ready = 0
_parked = set()
_alive = {}
_monotonic = _time.monotonic

error = RuntimeError
TIMEOUT_MAX = _native.TIMEOUT_MAX
_excepthook = _native._excepthook
_ExceptHookArgs = _native._ExceptHookArgs

_WOKEN, _DUE, _TIMED_OUT, _DEADLOCKED = 'woken', 'due', 'timed out', 'deadlocked'


def _spin(seconds):
    # Pyodide's own sleep can switch stacks and so give the host's thread to other work.
    deadline = _monotonic() + seconds
    while _monotonic() < deadline:
        pass


class _Suspension:
    """What run_sync suspends a thread on: an asyncio future in all that
    run_sync uses, whose callbacks are called as soon as it is resolved.
    run_sync can add its callback after that."""

    _asyncio_future_blocking = False

    def __init__(self):
        self._callbacks = []
        self._done = False

    def add_done_callback(self, callback, *, context=None):
        if self._done:
            callback(self)
        else:
            self._callbacks.append(callback)

    def done(self):
        return self._done

    def cancelled(self):
        return False

    def result(self):
        return None

    def exception(self):
        return None

    def resolve(self):
        self._done = True
        callbacks, self._callbacks = self._callbacks, []
        for callback in callbacks:
            callback(self)

    def __await__(self):
        yield self


def _halt_if_ended():
    """Called whenever a thread is about to run again."""
    if _exit_status is not None and _current == _MAIN:
        _os_exit(_exit_status)
    if closed or _exit_status is not None:
        _run_sync(_Suspension())


def _exit(status):
    """os._exit: a thread other than the main one stops where it is, and the
    main thread, woken if it waits, ends the process."""
    global _exit_status
    if _current == _MAIN:
        _os_exit(status)
    _exit_status = status
    for waiter in [w for w in _parked if w.ident == _MAIN]:
        _wake(waiter, _WOKEN)
    _halt_if_ended()


class _Waiter:
    __slots__ = ('ident', 'deadline', 'suspension', 'outcome')

    def __init__(self, timeout):
        self.ident = _current
        self.deadline = None if timeout is None else _monotonic() + max(0.0, timeout)
        self.suspension = None
        self.outcome = None


def _wake(waiter, outcome):
    global _ready
    if waiter.outcome is not None:
        return
    waiter.outcome = outcome
    _parked.discard(waiter)
    if waiter.suspension is not None:
        _ready += 1
        waiter.suspension.resolve()


def _hand_over():
    """Before the current thread stops running, makes sure another one will."""
    now = _monotonic()
    for waiter in [w for w in _parked if w.deadline is not None and w.deadline <= now]:
        _wake(waiter, _TIMED_OUT)
    if _ready > 0 or not _parked:
        return
    timed = [w for w in _parked if w.deadline is not None]
    if timed:
        _wake(min(timed, key=lambda w: w.deadline), _DUE)
        return
    own = [w for w in _parked if w.ident == _current]
    main = [w for w in _parked if w.ident == _MAIN]
    _wake((own or main or list(_parked))[0], _DEADLOCKED)


def _park(waiter):
    global _current, _ready
    me = _current
    _parked.add(waiter)
    _hand_over()
    if waiter.outcome is None:
        waiter.suspension = _Suspension()
        _run_sync(waiter.suspension)
        _ready -= 1
        _current = me
        _halt_if_ended()
    if waiter.outcome == _DUE:
        _spin(waiter.deadline - _monotonic())
        waiter.outcome = _TIMED_OUT
    if waiter.outcome == _DEADLOCKED:
        raise RuntimeError('deadlock: every thread is waiting, and none of the waits can end')
    return waiter.outcome


class LockType:
    __slots__ = ('_held', '_waiters', '__weakref__')

    def __init__(self):
        self._held = False
        self._waiters = _deque()

    def acquire(self, blocking=True, timeout=-1):
        if not blocking and timeout != -1:
            raise ValueError("can't specify a timeout for a non-blocking call")
        if timeout < 0 and timeout != -1:
            raise ValueError('timeout value must be a non-negative number')
        if not self._held:
            self._held = True
            return True
        if not blocking:
            return False
        waiter = _Waiter(None if timeout == -1 else timeout)
        while True:
            self._waiters.append(waiter)
            outcome = _park(waiter)
            if not self._held:
                self._held = True
                return True
            if outcome == _TIMED_OUT:
                return False
            waiter = _Waiter(None if waiter.deadline is None else waiter.deadline - _monotonic())

    def release(self):
        if not self._held:
            raise RuntimeError('release unlocked lock')
        self._held = False
        while self._waiters:
            waiter = self._waiters.popleft()
            if waiter.outcome is None:
                _wake(waiter, _WOKEN)
                return

    def locked(self):
        return self._held

    def _at_fork_reinit(self):
        self._held = False
        self._waiters.clear()

    acquire_lock = acquire
    release_lock = release
    locked_lock = locked

    def __enter__(self):
        return self.acquire()

    def __exit__(self, *exc):
        self.release()

    def __repr__(self):
        return f"<{'locked' if self._held else 'unlocked'} _thread.lock object at {id(self):#x}>"


allocate_lock = allocate = lock = LockType


class _ThreadHandle:
    __slots__ = ('ident', 'daemon', '_done', '_joiners')

    def __init__(self):
        self.ident = None
        self.daemon = True
        self._done = False
        self._joiners = []

    def is_done(self):
        return self._done

    def _set_done(self):
        self._done = True
        joiners, self._joiners = self._joiners, []
        for waiter in joiners:
            _wake(waiter, _WOKEN)

    def join(self, timeout=None):
        if self.ident == _current and not self._done:
            raise RuntimeError('Cannot join current thread')
        waiter = _Waiter(timeout)
        while not self._done:
            self._joiners.append(waiter)
            if _park(waiter) == _TIMED_OUT:
                return
            waiter = _Waiter(None if waiter.deadline is None else waiter.deadline - _monotonic())


def _make_thread_handle(ident):
    handle = _ThreadHandle()
    handle.ident = ident
    return handle


def start_joinable_thread(function, handle=None, daemon=True):
    global _last_ident, _ready
    handle = _ThreadHandle() if handle is None else handle
    _last_ident += 1
    ident = _last_ident
    handle.ident = ident
    handle.daemon = daemon
    _alive[ident] = handle

    # Nothing may escape a thread: Pyodide would report it through a device
    # file it cannot create here. The failure is reported here, where the
    # run's interrupt still reaches: reporting calls the exception's __str__
    # and writes to sys.stderr, which are the program's own code, and
    # finish() runs with the interrupt held off. A report that fails, or that
    # a limit cuts short, is dropped; the limit then ends the run.
    def run():
        global _current, _ready
        _ready -= 1
        _current = ident
        try:
            _halt_if_ended()
            function()
        except BaseException as error:
            if not isinstance(error, SystemExit):
                try:
                    _excepthook(_ExceptHookArgs((type(error), error, error.__traceback__, None)))
                except BaseException:
                    pass
        # Ready to finish, which the host calls once this stack has ended.
        _ready += 1

    # Runs no code of the program's.
    def finish():
        global _current, _ready
        _ready -= 1
        _current = ident
        del _alive[ident]
        handle._set_done()
        _hand_over()

    _ready += 1
    _switch.start(_create_proxy(run), _create_proxy(finish))
    return handle


def start_new_thread(function, args, kwargs=None):
    if not isinstance(args, tuple):
        raise TypeError('2nd arg must be a tuple')
    if kwargs is not None and not isinstance(kwargs, dict):
        raise TypeError('optional 3rd arg must be a dictionary')
    return start_joinable_thread(lambda: function(*args, **(kwargs or {}))).ident


start_new = start_new_thread


def _shutdown():
    for handle in [h for h in _alive.values() if not h.daemon]:
        handle.join()


def get_ident():
    return _current


get_native_id = get_ident


def _get_main_thread_ident():
    return _MAIN


def _is_main_interpreter():
    return True


def daemon_threads_allowed():
    return True


def _count():
    return len(_alive)


def stack_size(size=0):
    if size != 0:
        raise ValueError('the sandbox does not size thread stacks')
    return 0


def exit():
    raise SystemExit


exit_thread = exit


def interrupt_main(signum=2):
    _native.interrupt_main(signum)


def sleep(seconds):
    if seconds < 0:
        raise ValueError('sleep length must be non-negative')
    if _alive or _current != _MAIN:
        _park(_Waiter(seconds))
    else:
        _spin(seconds)


def install(switch):
    global _switch
    import queue
    import threading
    import _threading_local
    _switch = switch
    sys.modules['_thread'] = sys.modules[__name__]
    threading._start_joinable_thread = start_joinable_thread
    threading._allocate_lock = allocate_lock
    threading._LockType = threading.Lock = LockType
    threading._thread_shutdown = _shutdown
    threading._make_thread_handle = _make_thread_handle
    threading._ThreadHandle = _ThreadHandle
    threading.get_ident = get_ident
    threading.get_native_id = get_native_id
    threading._get_main_thread_ident = _get_main_thread_ident
    threading._CRLock = None
    threading.local = _threading_local.local
    threading._active_limbo_lock = threading._PyRLock()
    threading._main_thread._os_thread_handle = _make_thread_handle(_MAIN)
    queue.SimpleQueue = queue._PySimpleQueue
    _time.sleep = sleep
    os._exit = _exit

`;
