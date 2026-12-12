// Peak resident memory of the processes this one started: the workspace
// realm and whatever it runs. Read from /proc, so Linux only; elsewhere the
// study refuses to start rather than report a number it did not measure.

import { existsSync, readFileSync, readdirSync } from 'node:fs';

function parentOf(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name is in parentheses and may hold spaces; the parent pid is the second field after it.
    const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(after[1]);
  } catch {
    return undefined;
  }
}

function descendants(root: number): readonly number[] {
  const children = new Map<number, number[]>();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const parent = parentOf(pid);
    if (parent === undefined) continue;
    const list = children.get(parent) ?? [];
    list.push(pid);
    children.set(parent, list);
  }
  const out: number[] = [];
  const walk = (pid: number): void => {
    for (const child of children.get(pid) ?? []) {
      out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function highWater(pid: number): number {
  try {
    const match = /^VmHWM:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
    return match === null ? 0 : Number(match[1]) * 1024;
  } catch {
    return 0;
  }
}

/** Samples the high-water mark of every descendant process until stopped; returns the largest seen, in bytes. */
export function sampleChildMemory(intervalMs: number): { readonly stop: () => number } {
  if (!existsSync('/proc/self/status')) throw new Error('the reach study measures memory from /proc, which this host does not have');
  let peak = 0;
  const sample = (): void => {
    for (const pid of descendants(process.pid)) peak = Math.max(peak, highWater(pid));
  };
  const timer = setInterval(sample, intervalMs);
  return {
    stop: () => {
      sample();
      clearInterval(timer);
      return peak;
    },
  };
}
