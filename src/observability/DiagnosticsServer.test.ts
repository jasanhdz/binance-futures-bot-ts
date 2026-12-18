import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { DiagnosticsServer, type DiagnosticsServerOptions } from './DiagnosticsServer';

const logger = { info: () => {}, warn: () => {}, error: () => {} };
const servers: DiagnosticsServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
});

async function serve(
  options: Partial<DiagnosticsServerOptions> = {},
): Promise<(path: string, method?: string) => Promise<{ status: number; body: any }>> {
  const server = new DiagnosticsServer({
    port: 0,
    getDiagnostics: () => ({ version: 'RUNTIME_DIAGNOSTICS_V1', portfolioStrategies: {} }),
    logger,
    ...options,
  });
  servers.push(server);
  server.start();
  while (server.getPort() === undefined) await new Promise((resolve) => setTimeout(resolve, 1));
  const port = server.getPort();
  return (path, method = 'GET') =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(body) }));
      });
      req.on('error', reject);
      req.end();
    });
}

describe('DiagnosticsServer', () => {
  it('serves only the local read-only diagnostic route', async () => {
    let reads = 0;
    const get = await serve({
      getDiagnostics: () => {
        reads++;
        return { version: 'RUNTIME_DIAGNOSTICS_V1', portfolioStrategies: {} };
      },
    });

    const response = await get('/diagnostics/runtime');

    expect(response.status).toBe(200);
    expect(response.body.version).toBe('RUNTIME_DIAGNOSTICS_V1');
    expect(reads).toBe(1);
    // Deprecated alias of the pre-0009 path.
    expect((await get('/diagnostics/market-data')).status).toBe(200);
    expect((await get('/diagnostics/runtime', 'POST')).status).toBe(404);
    // Health routes exist only when handlers are configured.
    expect((await get('/health')).status).toBe(404);
    expect((await get('/ready')).status).toBe(404);
  });

  it('serves liveness and readiness with their HTTP status codes', async () => {
    let ready = false;
    let failed = false;
    const get = await serve({
      getLiveness: () => ({
        httpStatus: failed ? 503 : 200,
        body: { status: failed ? 'failed' : 'ok' },
      }),
      getReadiness: async () => ({
        httpStatus: ready ? 200 : 503,
        body: { ready, checks: [{ name: 'runtime', ok: ready }] },
      }),
    });

    expect(await get('/health')).toEqual({ status: 200, body: { status: 'ok' } });
    expect(await get('/ready?verbose=1')).toEqual({
      status: 503,
      body: { ready: false, checks: [{ name: 'runtime', ok: false }] },
    });
    ready = true;
    expect((await get('/ready')).status).toBe(200);
    failed = true;
    expect(await get('/health')).toEqual({ status: 503, body: { status: 'failed' } });
  });

  it('answers 503 when the readiness evaluation itself fails', async () => {
    const get = await serve({
      getReadiness: async () => Promise.reject(new Error('probe broke')),
    });
    expect(await get('/ready')).toEqual({
      status: 503,
      body: { ready: false, error: 'READINESS_UNAVAILABLE' },
    });
  });
});
