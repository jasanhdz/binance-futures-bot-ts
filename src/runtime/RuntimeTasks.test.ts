import { describe, expect, it } from 'vitest';
import { RuntimeTasks } from './RuntimeTasks';

describe('RuntimeTasks', () => {
  it('removes failed runtime tasks while preserving rejection for the caller', async () => {
    const tasks = new RuntimeTasks();
    await expect(
      tasks.track(async () => {
        throw new Error('failed');
      }),
    ).rejects.toThrow('failed');
    expect(tasks.size).toBe(0);
  });

  it('registers synchronous throws as rejections and tracks work before its first await', async () => {
    const tasks = new RuntimeTasks();
    let release!: () => void;
    const pending = tasks.track(() => new Promise<void>((resolve) => (release = resolve)));
    expect(tasks.size).toBe(1);
    await expect(
      tasks.track(() => {
        throw new Error('sync');
      }),
    ).rejects.toThrow('sync');
    release();
    await pending;
    expect(tasks.size).toBe(0);
  });
});
