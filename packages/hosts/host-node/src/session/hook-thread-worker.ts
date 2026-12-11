// The hook thread's side (H3): it compiles QuickJS once and runs each hook it
// is sent, one at a time, in a fresh instance under the hook's deadline. It is
// a thread of its own so that a hook that runs to its deadline holds nothing
// of the process that sent it: not a key typed at the terminal, not another
// session's turn (hook-thread.ts).

import { readFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { compileQuickJs } from '@fwa/wasm-tools';
import { answerHookRun } from './hook-queue.ts';
import type { HookRunMessage, HookThreadMessage } from './hook-queue.ts';
import type { HookThreadData } from './hook-thread.ts';

const port = parentPort;
if (port === null) throw new Error('the hook thread is started as a worker thread');
const data = workerData as HookThreadData;
const quickjs = await compileQuickJs(readFileSync(data.quickjsPath));
const program = { quickjs, memoryBytes: data.memoryBytes, stackBytes: data.stackBytes, now: () => Date.now() };

port.on('message', (message: HookRunMessage) => port.postMessage(answerHookRun(program, message)));
const ready: HookThreadMessage = { kind: 'Ready' };
port.postMessage(ready);
