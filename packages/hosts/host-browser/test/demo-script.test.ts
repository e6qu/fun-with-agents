// The demo's script (O6, 20.8), played by a Node session of the example
// configuration: no browser is needed to see that it runs to its end. Each
// round writes the plan again, grown by that round's three tasks; the reader
// and the reviewer are subagents of the plan's one workflow, and the reviewer
// sees the agent's change. `test-browser/demo.test.ts` plays it in Chromium.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ActorId, none } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import { DEFAULT_EXAMPLE, exampleConfig } from '@fwa/evals';
import { nodeHost, openNodeSession, silentTelemetry } from '@fwa/host-node';
import { DEMO_DONE, DEMO_WORKFLOW, demoProvider } from '../src/web/demo/script.ts';

test('O6, 20.8: the demo\'s script runs to its end twice; each round\'s plan hands on a reader, then a reviewer that sees the change, in one workflow that grows', { timeout: 300_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-demo-script-'));
  const opened = await openNodeSession({
    host: nodeHost(),
    directory,
    session: 'demo',
    configText: exampleConfig(DEFAULT_EXAMPLE),
    environment: {},
    fetch: async () => new Response('offline', { status: 503 }),
    providers: [demoProvider()],
    evaluation: none,
    telemetry: silentTelemetry,
    notify: () => undefined,
  });
  try {
    for (const round of [1, 2]) {
      opened.session.send('Show me what you can do.', 'Next');
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const phase = opened.session.stateOf(MAIN_AGENT).phase;
        if (phase.kind === 'Stopped' && opened.session.stateOf(MAIN_AGENT).counters.userTurns >= round) break;
      }
      const state = opened.session.stateOf(MAIN_AGENT);
      const said = opened.session
        .read(MAIN_AGENT, 0, state.seq - 1)
        .flatMap((event) => (event.kind === 'assistant_message' ? event.message.parts.flatMap((part) => (part.kind === 'Text' ? [part.text] : [])) : []));
      assert.equal(said.at(-1), DEMO_DONE, `round ${round} ends as the script does`);
      assert.ok(state.plan.kind === 'Some');
      assert.deepEqual(
        state.plan.value.reports.map((report) => `${report.task}:${report.end}`),
        [1, 2].filter((k) => k <= round).flatMap((k) => [`read-${k}:Succeeded`, `check-${k}:Succeeded`]),
      );
      assert.equal(state.counters.reservedTokens, 0);
    }
    const workflow = ActorId.parse(DEMO_WORKFLOW);
    assert.ok(workflow.ok);
    assert.deepEqual(opened.session.workflowState(workflow.value).nodes.map((node) => node.id), ['read-1', 'check-1', 'read-2', 'check-2']);
    // The reviewer read the program as the agent had changed it.
    const reviewer = ActorId.parse(`${DEMO_WORKFLOW}.check-2`);
    assert.ok(reviewer.ok);
    const read = opened.session.read(reviewer.value, 0, opened.session.stateOf(reviewer.value).seq - 1).find((event) => event.kind === 'tool_result' && event.ref.kind === 'Model' && event.ref.call === 'demo-task-2-2');
    assert.ok(read?.kind === 'tool_result' && read.outcome.kind === 'Succeeded');
    assert.match(new TextDecoder().decode(read.outcome.content.bytes), /letters/);
  } finally {
    await opened.workspace.terminate();
    rmSync(directory, { recursive: true, force: true });
  }
});
