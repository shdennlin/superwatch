/** Visibility-gated refresh scheduler (pure: clock and read are injected).
 *
 * The next poll is scheduled `interval` ms after a read settles, not on a wall-clock
 * cadence: avoiding overlapping native jobs and backlogs of missed ticks is the
 * priority. Hiding the panel aborts the running read and clears the timer; no I/O
 * happens while it is hidden. A shown panel nobody is at (another editor or app has the
 * focus) is read at a third of the pace. A read is published only if it belongs to the current generation. */
export interface Clock {
  set(delay: number, callback: () => void): unknown;
  clear(handle: unknown): void;
}

export class LiveRefresh<T> {
  private live = false;
  private attended = true;
  private disposed = false;
  private running = false;
  private pending = false;
  private generation = 0;
  private timer: unknown;
  private controller?: AbortController;

  constructor(private readonly clock: Clock,
    private readonly read: (signal: AbortSignal, generation: number) => Promise<T>,
    private readonly apply: (result: T, generation: number) => void,
    private readonly error: (reason: unknown) => void,
    private readonly interval = 10_000) {}

  setLive(value: boolean): void {
    if (this.disposed || value === this.live) return;
    this.live = value;
    if (!value) {
      this.generation += 1;
      this.pending = false;
      this.stopTimer();
      this.controller?.abort();
    } else this.refresh();
  }

  /** Whether someone is at the panel: sets the pace, and reads at once on return. */
  setAttended(value: boolean): void {
    if (value === this.attended) return;
    this.attended = value;
    if (value && !this.running) this.refresh();
  }

  /** Also the invalidation entry point after a root/settings change. */
  refresh(): void {
    if (this.disposed || !this.live) return;
    this.stopTimer();
    if (this.running) {
      this.pending = true;
      this.generation += 1;
      this.controller?.abort();
      return;
    }
    void this.run();
  }

  dispose(): void {
    this.setLive(false);
    this.disposed = true;
    this.stopTimer();
    this.controller?.abort();
  }

  /** A result may be published only by the newest, unaborted read while focused. */
  private current(controller: AbortController, generation: number): boolean {
    return !this.disposed && this.live && !controller.signal.aborted
      && generation === this.generation;
  }

  private stopTimer(): void {
    if (this.timer !== undefined) this.clock.clear(this.timer);
    this.timer = undefined;
  }

  private async run(): Promise<void> {
    this.running = true;
    this.pending = false;
    const generation = ++this.generation;
    const controller = new AbortController();
    this.controller = controller;
    try {
      const result = await this.read(controller.signal, generation);
      if (this.current(controller, generation)) this.apply(result, generation);
    } catch (reason) {
      if (this.current(controller, generation)) this.error(reason);
    } finally {
      this.running = false;
      if (this.controller === controller) this.controller = undefined;
      if (!(this.disposed || !this.live)) {
        if (this.pending) void this.run();
        else this.timer = this.clock.set(this.interval * (this.attended ? 1 : 3), () => {
          this.timer = undefined;
          this.refresh();
        });
      }
    }
  }
}
