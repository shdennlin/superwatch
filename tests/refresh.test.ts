import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LiveRefresh, type Clock } from '../src/refresh';

class FakeClock implements Clock {
  private now = 0;
  private next = 0;
  timers = new Map<number, { at: number; callback: () => void }>();
  set(delay: number, callback: () => void): unknown {
    const id = ++this.next;
    this.timers.set(id, { at: this.now + delay, callback });
    return id;
  }
  clear(handle: unknown): void {
    this.timers.delete(handle as number);
  }
  advance(ms: number): void {
    this.now += ms;
    for (const [id, timer] of [...this.timers]) {
      if (timer.at <= this.now) {
        this.timers.delete(id);
        timer.callback();
      }
    }
  }
}

interface Read {
  signal: AbortSignal;
  generation: number;
  resolve(value: string): void;
  reject(reason: unknown): void;
}

function harness() {
  const clock = new FakeClock();
  const reads: Read[] = [];
  const applied: [string, number][] = [];
  const errors: unknown[] = [];
  const refresh = new LiveRefresh<string>(
    clock,
    (signal, generation) => new Promise((resolve, reject) => {
      reads.push({ signal, generation, resolve, reject });
    }),
    (value, generation) => applied.push([value, generation]),
    (reason) => errors.push(reason),
  );
  return { clock, reads, applied, errors, refresh };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('blur aborts, refocus never overlaps, the old result is ignored, one new read follows', async () => {
  const h = harness();
  h.refresh.setLive(true);
  assert.equal(h.reads.length, 1);
  h.refresh.setLive(false);
  assert.equal(h.reads[0].signal.aborted, true);
  assert.equal(h.clock.timers.size, 0);
  h.refresh.setLive(true);
  assert.equal(h.reads.length, 1, 'no overlapping read while the first settles');
  h.reads[0].resolve('old');
  await settle();
  assert.deepEqual(h.applied, [], 'stale result never published');
  assert.equal(h.reads.length, 2, 'exactly one new read after settlement');
  h.reads[1].resolve('new');
  await settle();
  assert.deepEqual(h.applied.map(([v]) => v), ['new']);
  assert.equal(h.clock.timers.size, 1);
  h.refresh.dispose();
  assert.equal(h.clock.timers.size, 0, 'no timer remains after disposal');
  h.clock.advance(60_000);
  assert.equal(h.reads.length, 2);
});

test('the next poll is ten seconds after settlement, idle time triggers nothing extra', async () => {
  const h = harness();
  h.refresh.setLive(true);
  h.clock.advance(30_000); // a slow read: no backlog of overdue ticks
  assert.equal(h.reads.length, 1);
  h.reads[0].resolve('a');
  await settle();
  h.clock.advance(9_999);
  assert.equal(h.reads.length, 1);
  h.clock.advance(1);
  assert.equal(h.reads.length, 2);
  h.refresh.dispose();
});

test('manual refreshes during a read coalesce into one pending run and drop the old result', async () => {
  const h = harness();
  h.refresh.setLive(true);
  h.refresh.refresh();
  h.refresh.refresh();
  h.refresh.refresh();
  assert.equal(h.reads.length, 1);
  assert.equal(h.reads[0].signal.aborted, true, 'settings/root change cancels the old query');
  h.reads[0].resolve('before settings change');
  await settle();
  assert.equal(h.reads.length, 2);
  assert.deepEqual(h.applied, []);
  h.reads[1].resolve('after');
  await settle();
  assert.deepEqual(h.applied.map(([v]) => v), ['after']);
  h.refresh.dispose();
});

test('a read that ignores cancellation still cannot publish stale data or errors', async () => {
  const h = harness();
  h.refresh.setLive(true);
  h.refresh.setLive(false);
  h.reads[0].reject(new Error('late failure'));
  await settle();
  assert.deepEqual(h.errors, []);
  h.refresh.setLive(true);
  h.reads[1].reject(new Error('current failure'));
  await settle();
  assert.equal(h.errors.length, 1);
  assert.equal(h.clock.timers.size, 1, 'a failure still schedules the next poll');
  h.refresh.dispose();
});

test('unchanged focus events cause no read and unfocused refresh is ignored', () => {
  const h = harness();
  h.refresh.refresh();
  h.refresh.setLive(false);
  assert.equal(h.reads.length, 0);
  h.refresh.setLive(true);
  h.refresh.setLive(true);
  assert.equal(h.reads.length, 1);
  h.refresh.dispose();
});

test('dispose twice is harmless and stops everything', async () => {
  const h = harness();
  h.refresh.setLive(true);
  h.refresh.dispose();
  h.refresh.dispose();
  assert.equal(h.reads[0].signal.aborted, true);
  h.reads[0].resolve('late');
  await settle();
  h.refresh.setLive(true);
  h.refresh.refresh();
  assert.equal(h.reads.length, 1);
  assert.deepEqual(h.applied, []);
  assert.equal(h.clock.timers.size, 0);
});

test('a shown panel nobody is at reads less often, and at once when someone returns', async () => {
  const h = harness();
  h.refresh.setAttended(false);
  h.refresh.setLive(true);
  assert.equal(h.reads.length, 1, 'visible is enough to read');
  h.reads[0].resolve('a');
  await new Promise((done) => setImmediate(done));
  h.clock.advance(10_000);
  assert.equal(h.reads.length, 1, 'not at the attended pace');
  h.clock.advance(20_000);
  assert.equal(h.reads.length, 2);
  h.reads[1].resolve('b');
  await new Promise((done) => setImmediate(done));
  h.refresh.setAttended(true);
  assert.equal(h.reads.length, 3, 'returning reads without waiting');
});
