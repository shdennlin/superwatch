import { expect, test } from 'bun:test';
import { describe, hostMemoryLine, pageMemoryLine, Trace } from '../src/trace';
import type { NativeResponse } from '../src/backend/contracts';

const lines: string[] = [];
const sink = { appendLine: (line: string) => lines.push(line) };

test('off by default: nothing is written and the request passes straight through', async () => {
  lines.length = 0;
  const trace = new Trace(() => false, () => sink);
  trace.log('focus', 'gained');
  const send = trace.send(async () => ({ ok: true } as NativeResponse));
  expect((await send(1, { op: 'snapshot' } as never)).ok).toBe(true);
  expect(lines).toEqual([]);
});

test('on: requests are logged with generation, time and outcome; failures by name', async () => {
  lines.length = 0;
  let now = Date.UTC(2026, 10, 18, 9, 30, 0, 125);
  const trace = new Trace(() => true, () => sink, () => now);
  const ok = trace.send(async () => { now += 42; return { ok: true } as NativeResponse; });
  await ok(7, { op: 'history', repoId: 'billing', mode: 'recent', count: 300, continuation: 'tok' } as never);
  const bad = trace.send(async () => { now += 3; return { ok: false, error: { code: 'missingObject', message: 'x' } } as NativeResponse; });
  await bad(7, { op: 'commitDetails', repoId: 'docs', oid: 'f'.repeat(40) } as never);
  const stale = trace.send(async () => { const e = new Error('old'); e.name = 'StaleResponse'; throw e; });
  await expect(stale(6, { op: 'fileContent', repoId: 'docs' } as never)).rejects.toThrow('old');
  trace.log('page loaded');
  expect(lines).toEqual([
    '09:30:00.167 native history billing recent count=300 more gen=7 42ms ok',
    '09:30:00.170 native commitDetails docs ffffffff gen=7 3ms error missingObject',
    '09:30:00.170 native fileContent docs gen=6 0ms StaleResponse',
    '09:30:00.170 page loaded',
  ]);
});

test('the newest lines are also kept in memory, bounded', () => {
  const trace = new Trace(() => true, () => ({ appendLine: () => undefined }), () => 0);
  for (let i = 0; i < 520; i++) trace.log('event', String(i));
  expect(trace.recent.length).toBe(500);
  expect(trace.recent[0]).toBe('00:00:00.000 event 20');
  expect(trace.recent.at(-1)).toBe('00:00:00.000 event 519');
});

test('requests are described without paths', () => {
  expect(describe({ op: 'registerRoot', path: '/Users/someone/secret' } as never)).toBe('registerRoot');
});

test('memory lines are in whole megabytes', () => {
  const M = 1048576;
  expect(hostMemoryLine({ rss: 412.4 * M, heapUsed: 35.6 * M, heapTotal: 48 * M, external: 3 * M, arrayBuffers: 0.2 * M }))
    .toBe('host rss=412MB heap=36/48MB external=3MB arrayBuffers=0MB');
  expect(pageMemoryLine({ used: 22 * M, total: 30.6 * M })).toBe('page heap=22/31MB');
});
