import { createServer, type Server, type ServerResponse } from 'node:http';
import type { Logger } from './Logger';

/** An HTTP status and a JSON body. */
export interface HealthResponse {
  readonly httpStatus: number;
  readonly body: unknown;
}

export interface DiagnosticsServerOptions {
  /** YAML `diagnostics.port` (0 = pick a free port, used by tests). */
  readonly port?: number;
  /** YAML `diagnostics.host`. */
  readonly host?: string;
  readonly getDiagnostics: () => Record<string, unknown>;
  /** `GET /health` (liveness): 200 while the process is serving, 503 once the runtime failed. */
  readonly getLiveness?: () => HealthResponse;
  /** `GET /ready` (readiness): 200 when every health check passes, 503 otherwise. */
  readonly getReadiness?: () => Promise<HealthResponse>;
  readonly logger: Pick<Logger, 'info' | 'warn' | 'error'>;
}

/**
 * Local HTTP endpoints (bound to `diagnostics.host`, 127.0.0.1 by default):
 * - `GET /diagnostics/runtime`: runtime progress and portfolio snapshots
 *   (`/diagnostics/market-data` is a deprecated alias kept for one release).
 * - `GET /health`: liveness.
 * - `GET /ready`: readiness (runtime, clock, storage; portfolios informational).
 */
export class DiagnosticsServer {
  private readonly server: Server;

  constructor(private readonly options: DiagnosticsServerOptions) {
    this.server = createServer((request, response) => {
      const pathname = (request.url ?? '').split('?')[0];
      if (request.method !== 'GET') return send(response, 404, { error: 'NOT_FOUND' });
      if (pathname === '/diagnostics/runtime' || pathname === '/diagnostics/market-data')
        return this.diagnostics(response);
      if (pathname === '/health' && options.getLiveness) return this.liveness(response);
      if (pathname === '/ready' && options.getReadiness) {
        void this.readiness(response);
        return;
      }
      send(response, 404, { error: 'NOT_FOUND' });
    });
  }

  private diagnostics(response: ServerResponse): void {
    try {
      send(response, 200, this.options.getDiagnostics());
    } catch (error) {
      this.options.logger.error('runtime_diagnostics_failed', { error: String(error) });
      send(response, 503, { error: 'DIAGNOSTICS_UNAVAILABLE' });
    }
  }

  private liveness(response: ServerResponse): void {
    try {
      const result = this.options.getLiveness!();
      send(response, result.httpStatus, result.body);
    } catch (error) {
      send(response, 503, { status: 'error', error: String(error) });
    }
  }

  private async readiness(response: ServerResponse): Promise<void> {
    try {
      const result = await this.options.getReadiness!();
      send(response, result.httpStatus, result.body);
    } catch (error) {
      this.options.logger.warn('health_readiness_failed', { error: String(error) });
      send(response, 503, { ready: false, error: 'READINESS_UNAVAILABLE' });
    }
  }

  start(): void {
    const port = this.options.port ?? 8010;
    const host = this.options.host ?? '127.0.0.1';
    // EADDRINUSE and similar: the endpoints are down until a human fixes the port.
    this.server.on('error', (error) =>
      this.options.logger.error('diagnostics_server_error', { error: String(error) }),
    );
    this.server.listen(port, host, () => {
      this.options.logger.info('diagnostics_server_started', { host, port });
    });
  }

  getPort(): number | undefined {
    const address = this.server.address();
    return address && typeof address === 'object' ? address.port : undefined;
  }

  stop(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.server.listening) {
        resolve();
        return;
      }
      this.server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  let text: string;
  try {
    text = JSON.stringify(body);
  } catch (error) {
    status = 503;
    text = JSON.stringify({ error: 'SERIALIZATION_FAILED', detail: String(error) });
  }
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(text);
}
