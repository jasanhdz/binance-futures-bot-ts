/**
 * The position-supervision loop.
 *
 * Every tick it dispatches supervision for each symbol that has an open
 * position or a pending entry recovery. Symbols run concurrently (bounded by
 * `concurrency`) and independently: the loop never waits for a slow symbol, it
 * simply skips that symbol while its previous pass is still running, so one
 * symbol's slow exchange call never delays another symbol's exit evaluation.
 *
 * Flat symbols are scanned for manually opened positions on a slower cadence
 * (`adoptionScanIntervalMs`).
 */
import type { Logger } from '../observability/Logger';
import type { KeyedMutex } from '../shared/KeyedMutex';
import type { RuntimeTasks } from './RuntimeTasks';

export interface SupervisionLoopDeps {
  /** Configured universe (adoption scan candidates). */
  symbols: () => readonly string[];
  /** Symbols that need supervision this tick (open positions, pending recoveries). */
  dueSymbols: () => readonly string[];
  supervise: (symbol: string) => Promise<void>;
  adopt: (symbol: string) => Promise<void>;
  /** Per-symbol lock shared with entries: busy symbols are skipped this tick. */
  locks: KeyedMutex;
  tasks: RuntimeTasks;
  logger: Logger;
  tickIntervalMs: number;
  adoptionScanIntervalMs: number;
  concurrency: number;
  /** Called at the start of every tick (daily risk reset, progress). */
  onTick?: () => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface SupervisionLoopHealth {
  running: boolean;
  lastTickAtMs?: number;
  inFlight: string[];
  /** Start time of the oldest pass still running (deadlock detection). */
  oldestInFlightStartedAtMs?: number;
}

export class SupervisionLoop {
  private running = false;
  private readonly inFlight = new Map<string, number>();
  private pendingAdoption: string[] = [];
  /** Symbols signalled by the user-data stream that could not start immediately. */
  private readonly urgent = new Set<string>();
  private lastAdoptionScanAtMs = Number.NEGATIVE_INFINITY;
  private lastTickAtMs?: number;
  private wake?: () => void;
  private readonly now: () => number;

  constructor(private readonly deps: SupervisionLoopDeps) {
    this.now = deps.now ?? Date.now;
  }

  async run(): Promise<void> {
    this.running = true;
    while (this.running && !this.deps.tasks.stopping) {
      try {
        this.tick();
      } catch (error) {
        this.deps.logger.error('Loop error', { error: String(error) });
      }
      await this.pause(this.deps.tickIntervalMs);
    }
    this.running = false;
  }

  stop(): void {
    this.running = false;
    this.wake?.();
  }

  health(): SupervisionLoopHealth {
    const starts = [...this.inFlight.values()];
    return {
      running: this.running,
      lastTickAtMs: this.lastTickAtMs,
      inFlight: [...this.inFlight.keys()],
      oldestInFlightStartedAtMs: starts.length ? Math.min(...starts) : undefined,
    };
  }

  /**
   * Supervise `symbol` now instead of at the next tick (user-data stream: a stop
   * filled or the position closed). If the symbol is busy or the concurrency limit
   * is reached it is retried at the next tick. Returns true when started now.
   */
  requestSupervision(symbol: string): boolean {
    if (this.deps.tasks.stopping) return false;
    if (this.launch(symbol, () => this.deps.supervise(symbol))) return true;
    this.urgent.add(symbol);
    return false;
  }

  /** One dispatch round; returns the symbols started (tests and diagnostics). */
  tick(): { supervised: string[]; adopted: string[] } {
    const now = this.now();
    this.lastTickAtMs = now;
    this.deps.onTick?.();
    const supervised: string[] = [];
    const adopted: string[] = [];
    const urgent = [...this.urgent];
    this.urgent.clear();
    const due = new Set([...this.deps.dueSymbols(), ...urgent]);
    for (const symbol of due) {
      if (this.launch(symbol, () => this.deps.supervise(symbol))) supervised.push(symbol);
      else if (urgent.includes(symbol)) this.urgent.add(symbol);
    }
    if (now - this.lastAdoptionScanAtMs >= this.deps.adoptionScanIntervalMs) {
      this.lastAdoptionScanAtMs = now;
      const queued = new Set(this.pendingAdoption);
      for (const symbol of this.deps.symbols())
        if (!due.has(symbol) && !queued.has(symbol)) this.pendingAdoption.push(symbol);
    }
    const remaining: string[] = [];
    for (const symbol of this.pendingAdoption) {
      if (due.has(symbol)) continue;
      if (this.launch(symbol, () => this.deps.adopt(symbol))) adopted.push(symbol);
      else remaining.push(symbol);
    }
    this.pendingAdoption = remaining;
    return { supervised, adopted };
  }

  private launch(symbol: string, work: () => Promise<void>): boolean {
    if (this.deps.tasks.stopping) return false;
    if (this.inFlight.size >= Math.max(1, this.deps.concurrency)) return false;
    const release = this.deps.locks.tryAcquire(symbol);
    if (!release) return false;
    this.inFlight.set(symbol, this.now());
    void this.deps.tasks
      .track(work)
      .catch((error) => this.deps.logger.warn('Process error', { symbol, error: String(error) }))
      .finally(() => {
        this.inFlight.delete(symbol);
        release();
      });
    return true;
  }

  private pause(ms: number): Promise<void> {
    if (this.deps.sleep) return this.deps.sleep(ms);
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.wake = done;
    });
  }
}
