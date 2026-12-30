/** Validated, cancellable transport over the native addon. The host is the only
 * component that builds native requests; results are decoded, never cast. */
import type { EngineOptions, NativeAddon, NativeRequest, NativeResponse } from './contracts';
import { decodeResponse, DecodeError, type DecodeOptions } from './decode';

export class RequestAborted extends Error {
  /** What the core answered anyway, when the request reached it: it may finish before
   * it sees the cancel (a snapshot then is its latest), or say it was cancelled. */
  constructor(readonly answer?: NativeResponse) {
    super('request aborted');
    this.name = 'RequestAborted';
  }
}

export class StaleResponse extends Error {
  constructor(readonly generation: number, readonly current: number) {
    super(`response generation ${generation} is older than ${current}`);
    this.name = 'StaleResponse';
  }
}

export class ClientDisposed extends Error {
  constructor() {
    super('backend client disposed');
    this.name = 'ClientDisposed';
  }
}

type Distribute<T> = T extends unknown ? Omit<T, 'version' | 'generation'> : never;
/** A request body without the envelope fields the client fills in. */
export type RequestBody = Distribute<NativeRequest>;

/** Both hash lengths: registration reports the root's format only, and submodules may
 * use the other one; Rust accepts both as well. */
export const DEFAULT_DECODE: DecodeOptions = { hashLengths: [40, 64] };

export class BackendClient {
  private sequence = 0;
  private current = 0;
  private disposing?: Promise<void>;

  constructor(
    private readonly addon: NativeAddon,
    private readonly engineId: string,
    private readonly options: DecodeOptions = DEFAULT_DECODE,
  ) {}

  static create(addon: NativeAddon, options: Partial<EngineOptions> = {}): BackendClient {
    const engineId = addon.createEngine(JSON.stringify({ version: 1, ...options }));
    return new BackendClient(addon, engineId);
  }

  get disposed(): boolean {
    return this.disposing !== undefined;
  }

  /** Responses for generations older than this are discarded as stale. */
  advance(generation: number): void {
    if (generation > this.current) this.current = generation;
  }

  /** The read for `failed` did not land: answers for `to` (the snapshot still shown)
   * are current again, unless a newer read has started meanwhile. */
  rewind(failed: number, to: number): void {
    if (this.current === failed) this.current = to;
  }

  async send(generation: number, body: RequestBody, signal?: AbortSignal): Promise<NativeResponse> {
    if (this.disposing) throw new ClientDisposed();
    // Never create native work for a request that is already abandoned.
    if (signal?.aborted) throw new RequestAborted();
    const requestId = `q${++this.sequence}`;
    const onAbort = () => this.addon.cancel(this.engineId, requestId);
    signal?.addEventListener('abort', onAbort, { once: true });
    let json: string;
    try {
      json = await this.addon.request(
        this.engineId,
        requestId,
        JSON.stringify({ version: 1, generation, ...body }),
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    let response: NativeResponse;
    try {
      response = decodeResponse(json, this.options);
    } catch (reason) {
      // Stopped and unreadable: nothing is known about what the core did.
      if (signal?.aborted) throw new RequestAborted();
      throw reason;
    }
    if (response.requestId !== requestId) {
      throw new DecodeError('response.requestId', `expected ${requestId}, got ${response.requestId}`);
    }
    if (response.generation !== generation) {
      throw new DecodeError('response.generation', `expected ${generation}, got ${response.generation}`);
    }
    if (signal?.aborted) throw new RequestAborted(response);
    // Generation 0 is root registration and release, outside any snapshot: never stale
    // (otherwise switching roots after a snapshot read always failed).
    if (generation > 0 && generation < this.current) throw new StaleResponse(generation, this.current);
    return response;
  }

  /** Idempotent: the native engine is disposed exactly once. */
  dispose(): Promise<void> {
    this.disposing ??= this.addon.disposeEngine(this.engineId);
    return this.disposing;
  }
}
