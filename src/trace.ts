/** Opt-in timing trace (`superwatch.trace`, off by default) for finding where time goes:
 * page reloads, native requests with their duration and outcome, focus changes and the
 * page's actions. Lines go to an Output channel; nothing is sent anywhere. Free of
 * `vscode` imports: the channel is passed in, so the formatting is unit-tested. */
import type { RequestBody } from './backend/client';
import type { NativeResponse } from './backend/contracts';

export interface TraceSink {
  appendLine(line: string): void;
}

/** Lines kept in memory as well (for the extension tests and a quick look back). */
export const RECENT_LINES = 500;

export class Trace {
  /** The newest lines written, oldest first (at most RECENT_LINES). */
  readonly recent: string[] = [];

  constructor(private readonly enabled: () => boolean, private readonly sink: () => TraceSink, private readonly now = () => Date.now()) {}

  /** One line, stamped with the time of day to the millisecond. */
  log(event: string, detail = ''): void {
    if (!this.enabled()) return;
    const at = new Date(this.now()).toISOString().slice(11, 23);
    const line = `${at} ${event}${detail ? ` ${detail}` : ''}`;
    this.sink().appendLine(line);
    this.recent.push(line);
    if (this.recent.length > RECENT_LINES) this.recent.splice(0, this.recent.length - RECENT_LINES);
  }

  /** Wrap a client's `send`: logs the operation, generation, time and outcome. */
  send<S extends (generation: number, body: RequestBody, signal?: AbortSignal) => Promise<NativeResponse>>(send: S): S {
    return (async (generation: number, body: RequestBody, signal?: AbortSignal) => {
      if (!this.enabled()) return send(generation, body, signal);
      const started = this.now();
      const what = describe(body);
      try {
        const response = await send(generation, body, signal);
        this.log('native', `${what} gen=${generation} ${this.now() - started}ms ${response.ok ? 'ok' : `error ${response.error.code}`}`);
        return response;
      } catch (reason) {
        const name = reason instanceof Error ? reason.name : 'failure';
        this.log('native', `${what} gen=${generation} ${this.now() - started}ms ${name}`);
        throw reason;
      }
    }) as S;
  }
}

/** A request in a few words: the operation and what it is about (no paths beyond the
 * repository-relative ones the page already shows). */
export function describe(body: RequestBody): string {
  const b = body as Record<string, unknown>;
  const parts = [String(b.op)];
  if (typeof b.repoId === 'string') parts.push(b.repoId);
  if (typeof b.oid === 'string') parts.push(b.oid.slice(0, 8));
  if (typeof b.mode === 'string') parts.push(b.mode);
  if (typeof b.count === 'number') parts.push(`count=${b.count}`);
  if (typeof b.continuation === 'string') parts.push('more');
  return parts.join(' ');
}

/** How often memory is sampled while the trace is on. */
export const MEMORY_INTERVAL_MS = 30_000;

const whole = (bytes: number) => Math.round(bytes / 1048576);
const mb = (bytes: number) => `${whole(bytes)}MB`;

/** The extension host process (the native engine runs inside it, so `rss` counts it). */
export function hostMemoryLine(usage: { rss: number; heapUsed: number; heapTotal: number; external: number; arrayBuffers: number }): string {
  return `host rss=${mb(usage.rss)} heap=${whole(usage.heapUsed)}/${mb(usage.heapTotal)} external=${mb(usage.external)} arrayBuffers=${mb(usage.arrayBuffers)}`;
}

/** The page's JavaScript heap (Chromium's performance.memory), as the page reported it. */
export function pageMemoryLine(report: { used: number; total: number }): string {
  return `page heap=${whole(report.used)}/${mb(report.total)}`;
}
