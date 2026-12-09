import { request } from 'node:http';

/** The Docker Engine API version asked for; the `docker` program is never run. */
const API_VERSION = 'v1.43';

export class DockerApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = 'DockerApiError';
  }
}

/** A thin JSON client for the Docker Engine API over its unix socket. */
export class DockerApi {
  constructor(private readonly socketPath: string) {}

  call<T = unknown>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    options: { timeoutMs?: number } = {},
  ): Promise<{ status: number; body: T }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          socketPath: this.socketPath,
          path: `/${API_VERSION}${path}`,
          method,
          headers: payload
            ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              }
            : {},
          timeout: options.timeoutMs ?? 30_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown = undefined;
            try {
              parsed = text ? JSON.parse(text) : undefined;
            } catch {
              parsed = undefined;
            }
            resolve({ status: res.statusCode ?? 0, body: parsed as T });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', () =>
        reject(new DockerApiError('Docker could not be reached', null)),
      );
      if (payload) req.write(payload);
      req.end();
    });
  }

  /** Like `call`, but any status outside 2xx is an error (`allow` lists statuses that are not). */
  async ok<T = unknown>(
    what: string,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    allow: number[] = [],
  ): Promise<T> {
    const response = await this.call<T>(method, path, body);
    if (
      (response.status < 200 || response.status >= 300) &&
      !allow.includes(response.status)
    ) {
      throw new DockerApiError(
        `Docker refused to ${what} (HTTP ${response.status})`,
        response.status,
      );
    }
    return response.body;
  }
}
