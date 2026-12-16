/**
 * Two-lane dispatcher for Binance REST requests.
 *
 * - `order` lane: order placement and cancellation. FIFO among themselves and
 *   dispatched before any waiting read, without waiting for an in-flight read.
 * - `normal` lane: everything else. A read only starts when no order is
 *   queued or in flight.
 *
 * Each lane runs one request at a time, so at most one order and one read are in
 * flight together. Rate limiting (shared weight budget, 418/429 bans, request
 * spacing) is applied by the task itself when it is dispatched (see
 * BinanceExchange.enqueue), so priority never bypasses the limiter.
 */

export type RequestLane = 'order' | 'normal';

type Job = {
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

export interface RequestQueueMetrics {
  dispatched: Record<RequestLane, number>;
  /** Times an order was dispatched ahead of at least one waiting read. */
  ordersAheadOfReads: number;
  queued: Record<RequestLane, number>;
}

export class RequestQueue {
  private readonly lanes: Record<RequestLane, Job[]> = { order: [], normal: [] };
  private readonly active: Record<RequestLane, boolean> = { order: false, normal: false };
  private readonly metrics = { dispatched: { order: 0, normal: 0 }, ordersAheadOfReads: 0 };

  schedule<T>(task: () => Promise<T>, lane: RequestLane = 'normal'): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.lanes[lane].push({
        task,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.pump();
    });
  }

  getMetrics(): RequestQueueMetrics {
    return {
      dispatched: { ...this.metrics.dispatched },
      ordersAheadOfReads: this.metrics.ordersAheadOfReads,
      queued: { order: this.lanes.order.length, normal: this.lanes.normal.length },
    };
  }

  private pump(): void {
    if (!this.active.order && this.lanes.order.length) {
      if (this.lanes.normal.length) this.metrics.ordersAheadOfReads++;
      this.run('order', this.lanes.order.shift()!);
    }
    if (
      !this.active.normal &&
      !this.active.order &&
      !this.lanes.order.length &&
      this.lanes.normal.length
    )
      this.run('normal', this.lanes.normal.shift()!);
  }

  private run(lane: RequestLane, job: Job): void {
    this.active[lane] = true;
    this.metrics.dispatched[lane]++;
    let result: Promise<unknown>;
    try {
      result = Promise.resolve(job.task());
    } catch (error) {
      result = Promise.reject(error);
    }
    result.then(job.resolve, job.reject).finally(() => {
      this.active[lane] = false;
      this.pump();
    });
  }
}
