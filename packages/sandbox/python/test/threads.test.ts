import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyTrees, run, text } from './support/harness.ts';

const SCENARIOS = String.raw`
import concurrent.futures, queue, threading, time

barrier = threading.Barrier(5, timeout=10)
order = []
def meet(i):
    order.append('before')
    barrier.wait()
    order.append('after')
workers = [threading.Thread(target=meet, args=(i,)) for i in range(5)]
for worker in workers: worker.start()
for worker in workers: worker.join()
print('barrier', order == ['before'] * 5 + ['after'] * 5)

items = queue.Queue()
got = []
def consume():
    while (item := items.get()) is not None:
        got.append(item)
        items.task_done()
    items.task_done()
consumer = threading.Thread(target=consume)
consumer.start()
for i in range(5): items.put(i)
items.put(None)
items.join()
consumer.join()
print('queue', got)

with concurrent.futures.ThreadPoolExecutor(4) as pool:
    print('pool', list(pool.map(lambda x: x * x, range(6))))

event = threading.Event()
# A busy host may schedule us late. An unset event must wait at least until its deadline.
timeout = 0.1
deadline = time.monotonic() + timeout
print('event timeout', event.wait(timeout), time.monotonic() >= deadline)

log = []
def tick(name):
    for _ in range(3):
        log.append(name)
        time.sleep(0.01)
a, b = threading.Thread(target=tick, args=('a',)), threading.Thread(target=tick, args=('b',))
a.start(); b.start(); a.join(); b.join()
print('sleep', ''.join(log))

local = threading.local()
local.value = 'main'
seen = []
def look():
    local.value = 'thread'
    time.sleep(0)
    seen.append(local.value)
looker = threading.Thread(target=look)
looker.start(); looker.join()
print('local', local.value, seen)

names = []
named = threading.Thread(target=lambda: names.append(threading.current_thread().name), name='worker')
named.start(); named.join()
print('names', names, threading.current_thread().name, threading.active_count())

held = threading.RLock()
held.acquire()
results = []
contender = threading.Thread(target=lambda: results.append(held.acquire(timeout=0.05)))
contender.start(); contender.join()
held.release()
print('rlock contended', results)

condition = threading.Condition()
state = []
def wait_for_state():
    with condition:
        condition.wait_for(lambda: state)
        state.append('seen')
waiter = threading.Thread(target=wait_for_state)
waiter.start()
with condition:
    state.append('set')
    condition.notify_all()
waiter.join()
print('condition', state)

threading.Thread(target=threading.Event().wait, daemon=True).start()
print('daemon left waiting')
`;

test('threads: barriers, queues, pools, timeouts, sleeps, thread-locals, names, locks and conditions work as in Python', async (t) => {
  const result = await run({ ...emptyTrees(t), code: SCENARIOS });
  assert.equal(text(result.stderr), '');
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.equal(
    text(result.stdout),
    [
      'barrier True',
      'queue [0, 1, 2, 3, 4]',
      'pool [0, 1, 4, 9, 16, 25]',
      'event timeout False True',
      'sleep ababab',
      "local main ['thread']",
      "names ['worker'] MainThread 1",
      'rlock contended [False]',
      "condition ['set', 'seen']",
      'daemon left waiting',
      '',
    ].join('\n'),
  );
});

test('threads: the host gets its thread back only when the program has ended (D4)', async (t) => {
  let turns = 0;
  let counting = true;
  const count = (): void => {
    turns += 1;
    if (counting) setImmediate(count);
  };
  setImmediate(count);
  const marks: number[] = [];
  const result = await run({
    ...emptyTrees(t),
    code: String.raw`
import threading, time
__fwa_host__('start')
done = threading.Event()
def work():
    time.sleep(0.05)
    done.set()
threads = [threading.Thread(target=work) for _ in range(4)]
for thread in threads: thread.start()
done.wait()
for thread in threads: thread.join()
__fwa_host__('end')
`,
    hostCall: () => {
      marks.push(turns);
      return '';
    },
  });
  counting = false;
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(marks.length, 2);
  assert.equal(marks[1], marks[0], 'no task of the host ran while the program did');
});

test('threads: a wait that can never end fails with a deadlock, reported once', async (t) => {
  const result = await run({
    ...emptyTrees(t),
    code: 'import threading\nnever = threading.Event()\nwaiter = threading.Thread(target=never.wait)\nwaiter.start()\nwaiter.join()',
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 1 });
  const stderr = text(result.stderr);
  assert.match(stderr, /File "<python>", line 5, in <module>\n {4}waiter\.join\(\)/);
  assert.match(stderr, /RuntimeError: deadlock: every thread is waiting, and none of the waits can end\n$/);
  assert.doesNotMatch(stderr, /During handling/);
});

test('threads: a thread that raises is reported and the program goes on', async (t) => {
  const result = await run({
    ...emptyTrees(t),
    code: 'import threading\ndef fail():\n    raise ValueError("boom")\nthread = threading.Thread(target=fail)\nthread.start()\nthread.join()\nprint("after", thread.is_alive())',
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.equal(text(result.stdout), 'after False\n');
  assert.match(text(result.stderr), /^Exception in thread Thread-1 \(fail\):\nTraceback/);
  assert.match(text(result.stderr), /ValueError: boom\n$/);
});

test('threads: the program ends once its threads have, unless they are daemons', async (t) => {
  const result = await run({
    ...emptyTrees(t),
    code: 'import threading, time\ndef late():\n    time.sleep(0.05)\n    print("thread done")\nthreading.Thread(target=late).start()\nprint("main done")',
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.equal(text(result.stdout), 'main done\nthread done\n');
});

test('threads: os._exit in a thread ends the program with that status', async (t) => {
  const result = await run({
    ...emptyTrees(t),
    code: 'import os, threading\nnever = threading.Event()\nthreading.Thread(target=lambda: os._exit(9)).start()\nnever.wait()\nprint("never")',
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 9 });
  assert.equal(text(result.stdout), '');
});

test('threads: a time limit stops a program whose threads never wait, and so does a kill', async (t) => {
  const spinning = 'import threading\ndef spin():\n    while True: pass\nthreading.Thread(target=spin).start()\nwhile True: pass';
  const limited = await run({ ...emptyTrees(t), code: spinning, wallMs: 2_000 });
  assert.deepEqual(limited.end, { kind: 'LimitExceeded', limit: 'Time' });

  const startedAt = performance.now();
  const killed = await run({
    ...emptyTrees(t),
    code: 'import threading\ndef spin():\n    while True: pass\nthreading.Thread(target=spin).start()\nthreading.Event().wait()',
    stopRequested: () => performance.now() - startedAt > 2_500,
  });
  assert.deepEqual(killed.end, { kind: 'Stopped' });
});

test('threads: a failed thread is reported where a limit still reaches, so an endless __str__ or sys.stderr cannot hold the run (seventh review, finding 2)', async (t) => {
  const reported = await run({
    ...emptyTrees(t),
    code: 'import _thread, threading\ndone = threading.Event()\ndef fail():\n    try:\n        raise ValueError("boom")\n    finally:\n        done.set()\n_thread.start_new_thread(fail, ())\ndone.wait()\nimport time; time.sleep(0.01)\nprint("after")',
  });
  assert.deepEqual(reported.end, { kind: 'Exited', code: 0 });
  assert.equal(text(reported.stdout), 'after\n');
  assert.match(text(reported.stderr), /ValueError: boom\n$/);

  const endlessStr = 'import _thread, time\nclass Endless(Exception):\n    def __str__(self):\n        while True: pass\ndef fail():\n    raise Endless()\n_thread.start_new_thread(fail, ())\ntime.sleep(60)';
  const limited = await run({ ...emptyTrees(t), code: endlessStr, wallMs: 2_000 });
  assert.deepEqual(limited.end, { kind: 'LimitExceeded', limit: 'Time' });

  const endlessStderr = 'import _thread, sys, time\nclass Endless:\n    def write(self, text):\n        while True: pass\n    def flush(self): pass\nsys.stderr = Endless()\ndef fail():\n    raise ValueError("boom")\n_thread.start_new_thread(fail, ())\ntime.sleep(60)';
  const startedAt = performance.now();
  const killed = await run({ ...emptyTrees(t), code: endlessStderr, stopRequested: () => performance.now() - startedAt > 2_000 });
  assert.deepEqual(killed.end, { kind: 'Stopped' });
});
