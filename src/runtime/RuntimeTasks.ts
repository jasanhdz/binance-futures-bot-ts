/**
 * Runtime admission flags plus the set of in-flight runtime operations, so
 * shutdown can close admission, wait for every operation and only then flush
 * state and close the durable journals.
 */
export class RuntimeTasks {
  /** Set once stop() starts; new work is refused from then on. */
  stopping = false;
  /** False during startup reconciliation and after stop(). */
  acceptingEntries = true;
  private readonly active = new Set<Promise<unknown>>();

  get size(): number {
    return this.active.size;
  }

  snapshot(): Promise<unknown>[] {
    return [...this.active];
  }

  /**
   * Registers the operation before its first await so a reentrant shutdown sees it.
   * The caller still observes the operation's rejection.
   */
  track<T>(operation: () => Promise<T>): Promise<T> {
    let resolveTask!: (value: T | PromiseLike<T>) => void;
    let rejectTask!: (reason: unknown) => void;
    const task = new Promise<T>((resolve, reject) => {
      resolveTask = resolve;
      rejectTask = reject;
    });
    this.active.add(task);
    void task.then(
      () => this.active.delete(task),
      () => this.active.delete(task),
    );
    try {
      resolveTask(operation());
    } catch (error) {
      rejectTask(error);
    }
    return task;
  }
}
