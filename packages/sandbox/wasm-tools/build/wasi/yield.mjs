// WebKit can leave a terminated Worker running in a pure Wasm loop, still
// holding the workspace files. Give it a boundary at which to stop, even
// for a loop which makes no system calls. sched_yield lets the host check the
// deadline. The counter belongs to one instance, never to guest memory.
import { readFileSync, writeFileSync } from 'node:fs';

// wasm2wat --generate-names resolves every reference (including the indirect
// call table) by name before adding an import renumbers defined functions.
const file = process.argv[2];
const source = readFileSync(file, 'utf8');
const firstFunction = source.search(/^  \(func /m);
const end = source.lastIndexOf(')');
if (firstFunction < 0 || end <= firstFunction || source.includes('sched_yield')) throw new Error('unexpected WASI module');
const header = '  (import "wasi_snapshot_preview1" "sched_yield" (func $fwa_yield (result i32)))\n';
const tick = `
  (global $fwa_count (mut i32) (i32.const 0))
  (func $fwa_tick
    (global.set $fwa_count (i32.add (global.get $fwa_count) (i32.const 1)))
    (if (i32.eqz (i32.and (global.get $fwa_count) (i32.const 4095)))
      (then (drop (call $fwa_yield)))))
)`;
// In WABT's flat syntax each loop header occupies its own line. A branch
// to the loop executes the inserted call again, preserving the value stack.
const body = source.slice(firstFunction, end).replace(/^([ ]*)loop\b.*$/gm, '$&\n$1  call $fwa_tick');
if (!body.includes('call $fwa_tick')) throw new Error('no loop headers found');
writeFileSync(file, source.slice(0, firstFunction) + header + body + tick);
