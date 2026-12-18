import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FileTelegramOffsetStore,
  MemoryTelegramOffsetStore,
  TelegramBotCommandListener,
  responseToHtml,
  type TelegramUpdate,
  type TelegramUpdatesTransport,
} from './TelegramBotCommandListener';
import { TelegramCommandRouter } from './TelegramCommandRouter';

const NOW = Date.parse('2026-12-17T10:00:00Z');
const OWNER = 42;

const update = (id: number, text: string, overrides: Partial<TelegramUpdate['message']> = {}) =>
  ({
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(NOW / 1000) - 5,
      text,
      chat: { id: OWNER, type: 'private' },
      from: { id: OWNER, username: 'owner' },
      ...overrides,
    },
  }) satisfies TelegramUpdate;

/** Fake Bot API: returns the queued updates with id >= offset (like Telegram). */
function fakeTelegram(queue: TelegramUpdate[]) {
  const offsets: (number | undefined)[] = [];
  const transport: TelegramUpdatesTransport = vi.fn(async (body) => {
    offsets.push(body.offset);
    return queue.filter((u) => body.offset === undefined || u.update_id >= body.offset);
  });
  return { transport, offsets };
}

function build(
  queue: TelegramUpdate[],
  offsetStore = new MemoryTelegramOffsetStore(),
  actionCommandsEnabled = false,
) {
  const runs: string[] = [];
  const router = new TelegramCommandRouter(
    [
      {
        name: 'status',
        kind: 'query',
        summary: 's',
        run: () => {
          runs.push('status');
          return { html: '<b>ok</b> a&amp;b' };
        },
      },
      {
        name: 'reset_risk',
        kind: 'action',
        summary: 'r',
        run: () => {
          runs.push('reset_risk');
          return 'RESET **hecho** <x>';
        },
      },
    ],
    { allowedUserIds: [String(OWNER)], actionCommandsEnabled, minIntervalMs: 0, now: () => NOW },
  );
  const sent: { chatId: string; html: string }[] = [];
  const client = {
    sendHtmlToChat: vi.fn(async (chatId: string, html: string) => {
      sent.push({ chatId, html });
    }),
  };
  const telegram = fakeTelegram(queue);
  const listener = new TelegramBotCommandListener({
    token: 'TOKEN',
    client,
    router,
    offsetStore,
    transport: telegram.transport,
    now: () => NOW,
  });
  return { listener, sent, runs, telegram, offsetStore };
}

describe('TelegramBotCommandListener', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('answers an authorized command in its chat and acknowledges the offset', async () => {
    const { listener, sent, offsetStore, telegram } = build([update(10, '/status')]);
    await expect(listener.pollOnce()).resolves.toBe(1);
    expect(sent).toEqual([{ chatId: String(OWNER), html: '<b>ok</b> a&amp;b' }]);
    expect(offsetStore.offset).toBe(11);
    expect(telegram.offsets).toEqual([undefined]);
    await listener.pollOnce();
    expect(telegram.offsets.at(-1)).toBe(11);
    expect(sent).toHaveLength(1);
  });

  it('does not reply to unauthorized senders or other groups', async () => {
    const { listener, sent, runs, offsetStore } = build([
      update(1, '/status', { from: { id: 7 }, chat: { id: 7, type: 'private' } }),
      update(2, '/status', { chat: { id: -100555, type: 'group' } }),
    ]);
    await listener.pollOnce();
    expect(sent).toEqual([]);
    expect(runs).toEqual([]);
    expect(offsetStore.offset).toBe(3);
  });

  it('resumes from the persisted offset after a restart: old commands never run again', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-offset-'));
    dirs.push(dir);
    const file = path.join(dir, 'state', 'telegram-commands.json');
    const queue = [update(100, '/status'), update(101, '/status')];

    const first = build(queue, new FileTelegramOffsetStore(file));
    await first.listener.pollOnce();
    expect(first.runs).toEqual(['status', 'status']);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ version: 1, offset: 102 });

    // Restart: a new listener with the same file; Telegram still returns the old updates if
    // asked without an offset, so the persisted one must be used.
    queue.push(update(102, '/status'));
    const second = build(queue, new FileTelegramOffsetStore(file));
    await second.listener.pollOnce();
    expect(second.telegram.offsets).toEqual([102]);
    expect(second.runs).toEqual(['status']);
  });

  it('acknowledges before handling: a crash while handling does not re-run it', async () => {
    const offsetStore = new MemoryTelegramOffsetStore();
    const savedBeforeHandling: (number | undefined)[] = [];
    const listener = new TelegramBotCommandListener({
      token: 'TOKEN',
      client: { sendHtmlToChat: vi.fn() },
      offsetStore,
      transport: fakeTelegram([update(5, '/status')]).transport,
      now: () => NOW,
      router: {
        handleMessage: async () => {
          savedBeforeHandling.push(offsetStore.offset);
          throw new Error('boom');
        },
      },
    });
    await listener.pollOnce();
    expect(savedBeforeHandling).toEqual([6]);
    expect(offsetStore.offset).toBe(6);
  });

  it('skips stale commands (sent while the bot was down) without running them', async () => {
    const stale = update(1, '/reset_risk motivo', { date: Math.floor(NOW / 1000) - 3_600 });
    const { listener, runs, sent, offsetStore } = build([stale], undefined, true);
    await listener.pollOnce();
    expect(runs).toEqual([]);
    expect(sent).toEqual([]);
    expect(offsetStore.offset).toBe(2);
  });

  it('escapes plain-string replies (light markup) and keeps HTML replies', async () => {
    const { listener, sent } = build([update(1, '/reset_risk motivo')], undefined, true);
    await listener.pollOnce();
    expect(sent[0].html).toBe('RESET <b>hecho</b> &lt;x&gt;');
    expect(responseToHtml(['a<b', { html: '<i>x</i>' }])).toEqual(['a&lt;b', '<i>x</i>']);
  });

  it('logs a failed poll without the token and keeps the offset', async () => {
    const warn = vi.fn();
    const offsetStore = new MemoryTelegramOffsetStore(9);
    const listener = new TelegramBotCommandListener({
      token: 'SECRET',
      client: { sendHtmlToChat: vi.fn() },
      router: { handleMessage: vi.fn() },
      offsetStore,
      logger: { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      transport: async () => {
        throw new Error('fetch https://api.telegram.org/botSECRET/getUpdates failed');
      },
    });
    await expect(listener.pollOnce()).resolves.toBe(0);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET');
    expect(offsetStore.offset).toBe(9);
  });

  it('treats an unreadable offset file as no offset', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-offset-'));
    dirs.push(dir);
    const file = path.join(dir, 'telegram-commands.json');
    fs.writeFileSync(file, '{not json');
    const warn = vi.fn();
    expect(new FileTelegramOffsetStore(file, { warn }).load()).toBeUndefined();
    expect(warn).toHaveBeenCalledWith('telegram_command_offset_unreadable', expect.anything());
  });
});
