// An existing workspace wakes for two callers. Drive only the worker end
// of the wire and the public API, and count actual frames and completions.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { none, octetPayload } from '../../../packages/agent/core/src/index.ts';
import { count, effect, layer, millis, path } from '../../../packages/agent/core/test/support.ts';
import { realmMessage } from '../../../packages/agent/ports/src/index.ts';
import type { RealmMessageBody, RealmRequest } from '../../../packages/agent/ports/src/index.ts';
import { RealmClient, discardTelemetry, observer } from '../../../packages/agent/runtime/src/index.ts';
import { remoteStarter } from '../../../packages/hosts/host-node/src/sandbox/fleet/client.ts';
import { block, commit, hash } from '../../../packages/hosts/host-node/src/sandbox/fleet/replica.ts';

const execution = effect('main#1:exec');
const root = layer('L1');
const image = Buffer.from('old');
const seal = commit(image.length, [hash(image)]);

async function observe(file: string, schedule: string) {
  let input: (line: string) => void = () => assert.fail();
  let drop: () => void = () => assert.fail();
  let connections = 0;
  let exec = -1;
  const state = { ready: 0, started: 0, stop: 0, finish: 0, sent: 0, kills: 0, notices: 0, result: 0, peer: 0 };
  const reply = (id: number, body: RealmMessageBody) => input('R' + realmMessage.encode({ id, body }));
  const start = remoteStarter({
    connect(receive, ended) {
      connections++;
      input = receive;
      drop = ended;
      queueMicrotask(() => receive('A'));
      return {
        async send(line) {
          if (!line.startsWith('R')) return;
          const { id, body }: RealmRequest = JSON.parse(line.slice(1));
          if (body.kind === 'Exec') {
            exec = id;
            assert.equal(body.request.execution, execution);
            state.sent++;
          } else {
            if (body.kind === 'Kill') {
              assert.equal(body.execution, execution);
              state.kills++;
            } else assert.equal(body.kind, 'CommitMounts');
            reply(id, { kind: 'Done' });
          }
        },
        close() {},
      };
    },
  }, file, {
    workingDirectory: '/workspace', pageCacheBytes: 65536, maxFileBytes: 65536, maxLayerDepth: 4,
    chunking: { minBytes: 1024, averageBytes: 4096, maxBytes: 16384 }, processKillGraceMs: 1000,
  }, false);

  const first = RealmClient.open({ start, prelude: () => '', hardKillGraceMs: 5000, log: observer(discardTelemetry, 'realm', Date.now) });
  await tick();
  input(block(0, image));
  input(seal);
  reply(0, { kind: 'Ready', base: none, database: 'Created', root });
  const { workspace } = await first;
  await workspace.terminate();
  const program = workspace.exec({
    execution, layer: root, cwd: path('/'), program: { kind: 'Shell', command: 'echo test' },
    access: { readable: [], writable: [], protected: [] }, seed: { time: millis(1), random: 1 },
    limits: { wallMs: count(10000), memoryBytes: count(65536), outputBytes: count(100), hostCalls: count(0) },
  }, () => assert.fail(), { trace: none, started: () => { state.notices++; } }).then(({ end }) => {
    assert.ok(end.kind === 'Exited' || end.kind === 'Killed');
    state.result = end.kind === 'Exited' ? 1 : 2;
  });
  const peer = workspace.commitMounts().then(() => { state.peer = 1; }, () => { state.peer = 2; });
  await tick();
  const trace = [{ ...state }];
  try {
    for (const event of schedule) {
      switch (event) {
        case 'K':
          state.stop = 1 + state.ready + state.started;
          workspace.kill(execution, 'Ask');
          break;
        case 'R':
          state.ready = 1;
          input(seal);
          reply(0, { kind: 'Ready', base: none, database: 'Opened', root });
          break;
        case 'S':
          state.started = 1;
          reply(exec, { kind: 'Started' });
          break;
        case 'E':
        case 'F': {
          state.finish = event === 'E' ? 1 : 2;
          const empty = octetPayload(new Uint8Array(0));
          reply(exec, {
            kind: 'ProcessDone', end: event === 'E' ? { kind: 'Exited', code: 0 } : { kind: 'Killed', detail: 'stopped' },
            stdout: empty, stderr: empty, value: { kind: 'NoValue' }, changes: [],
          });
          break;
        }
        case 'D':
          state.finish = 3;
          drop();
          break;
        default: assert.fail(event);
      }
      await tick();
      trace.push({ ...state });
    }
    assert.equal(connections, 2, schedule);
    assert.ok(state.result && state.peer, schedule);
    await Promise.all([program, peer]);
    return trace;
  } finally {
    await workspace.terminate();
  }
}

export async function observeCancellations(work: string, verbose: boolean) {
  const traces = [];
  for (const schedule of ['D', 'KD', 'KR', 'RD', 'RKD', 'RKF', 'RKSD', 'RKSE', 'RSD', 'RSE', 'RSKD', 'RSKE']) {
    const trace = await observe(join(work, 'cancel-' + schedule + '.sqlite'), schedule);
    if (verbose) {
      console.log('cancel', schedule);
      console.table(trace);
    }
    traces.push(trace);
  }
  return traces;
}
