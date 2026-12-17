import WebSocket from 'ws';
import type { RawWebSocket } from './MarketDataHub';

export interface WsSocket {
  close(): void;
  on(event: 'open', listener: () => void): void;
  on(event: 'message', listener: (data: unknown) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): void;
}

export function createWsWebSocket(
  url: string,
  createSocket: (url: string) => WsSocket = (address) => new WebSocket(address),
): RawWebSocket {
  const socket = createSocket(url);
  const rawSocket: RawWebSocket = {
    close: () => socket.close(),
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
  };

  socket.on('open', () => rawSocket.onopen?.({}));
  // ws v8 delivers text frames as Buffer (or Buffer[] / ArrayBuffer): hand consumers the
  // UTF-8 text, as a browser WebSocket would. A Buffer reached the user-data parser,
  // which discarded every message (testnet 2026-12, F4).
  socket.on('message', (data) => rawSocket.onmessage?.({ data: messageText(data) }));
  socket.on('error', (error) => rawSocket.onerror?.(error));
  socket.on('close', (code, reason) => rawSocket.onclose?.({ code, reason }));

  return rawSocket;
}

/** Text of a `ws` message payload; anything that is not binary data is passed through. */
export function messageText(data: unknown): unknown {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data) && data.every((part) => Buffer.isBuffer(part)))
    return Buffer.concat(data as Buffer[]).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data))
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  return data;
}
