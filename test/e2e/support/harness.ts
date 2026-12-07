/**
 * Processes, containers and HTTP helpers of the end-to-end test. Everything it
 * starts is local and thrown away: a Postgres container with a random
 * password, and `iam`, `home` and flow-engine with an environment built from
 * scratch (nothing is inherited from the shell or taken from a .env file).
 */
import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnSyncReturns,
} from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from 'pg';

export const ENGINE_DIR = path.resolve(__dirname, '../../..');
export const HOME_DIR = path.resolve(
  process.env.E2E_HOME_DIR ?? path.join(ENGINE_DIR, '../home'),
);
export const IAM_DIR = path.resolve(
  process.env.E2E_IAM_DIR ?? path.join(ENGINE_DIR, '../iam'),
);
const POSTGRES_IMAGE =
  process.env.E2E_POSTGRES_IMAGE ?? 'postgres:18-alpine3.22';
const GUARD = path.join(__dirname, 'no-egress.cjs');

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until<T>(
  what: string,
  probe: () => Promise<T | undefined | null | false>,
  timeoutMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) {
      const reason = last instanceof Error ? `: ${last.message}` : '';
      throw new Error(`timed out waiting for ${what}${reason}`);
    }
    await sleep(500);
  }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** Logs, the egress record and the empty dotenv file of one run. */
export class Workspace {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-e2e-'));
  readonly emptyEnvFile = path.join(this.dir, 'empty.env');
  readonly egressLog = path.join(this.dir, 'egress.log');
  private readonly secrets: string[] = [];

  constructor() {
    fs.writeFileSync(this.emptyEnvFile, '');
    fs.writeFileSync(this.egressLog, '');
  }

  /** A random value that is blanked in every log this harness writes. */
  secret(bytes = 32): string {
    const value = randomBytes(bytes).toString('hex');
    this.secrets.push(value);
    return value;
  }

  redact(text: string): string {
    return this.secrets.reduce(
      (out, secret) => out.split(secret).join('[redacted]'),
      text,
    );
  }

  logFile(name: string): string {
    return path.join(this.dir, `${name}.log`);
  }

  blockedConnections(): string[] {
    const lines = fs.readFileSync(this.egressLog, 'utf8').split('\n');
    return [...new Set(lines.filter(Boolean))].sort();
  }

  /**
   * The environment of a child process. Every name in the project's .env is
   * first set to empty, so that a loader that finds the file anyway cannot
   * supply a value (dotenv never overrides a variable that is set).
   */
  env(
    service: string,
    values: Record<string, string>,
    projectDir?: string,
  ): NodeJS.ProcessEnv {
    const blanked: Record<string, string> = {};
    const envFile = projectDir && path.join(projectDir, '.env');
    if (envFile && fs.existsSync(envFile)) {
      for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
        const name = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(
          line,
        )?.[1];
        if (name) blanked[name] = '';
      }
    }
    return {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: process.env.LANG ?? 'C.UTF-8',
      ...blanked,
      NUXT_TELEMETRY_DISABLED: '1',
      DOTENV_CONFIG_PATH: this.emptyEnvFile,
      NODE_OPTIONS: `--require ${GUARD}`,
      E2E_EGRESS_LOG: this.egressLog,
      E2E_SERVICE: service,
      ...values,
    };
  }
}

const running = new Set<ChildProcess>();

function killGroup(child: ChildProcess, signal: NodeJS.Signals) {
  try {
    process.kill(-child.pid!, signal);
  } catch {
    // already gone
  }
}

const groupAlive = (child: ChildProcess) => {
  try {
    process.kill(-child.pid!, 0);
    return true;
  } catch {
    return false;
  }
};

/** A long running service, in its own process group so that all of it dies. */
export class Service {
  private child?: ChildProcess;

  constructor(
    private readonly workspace: Workspace,
    readonly name: string,
    private readonly command: string[],
    private readonly cwd: string,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  start(): void {
    const log = this.workspace.logFile(this.name);
    const child = spawn(this.command[0], this.command.slice(1), {
      cwd: this.cwd,
      env: this.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const write = (chunk: Buffer) =>
      fs.appendFileSync(log, this.workspace.redact(chunk.toString()));
    child.stdout.on('data', write);
    child.stderr.on('data', write);
    child.on('exit', (code, signal) =>
      fs.appendFileSync(log, `\n[harness] exited ${code ?? signal}\n`),
    );
    running.add(child);
    this.child = child;
  }

  get exited(): boolean {
    return !this.child || this.child.exitCode !== null;
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    killGroup(child, 'SIGTERM');
    const deadline = Date.now() + 10_000;
    while (groupAlive(child) && Date.now() < deadline) await sleep(100);
    killGroup(child, 'SIGKILL');
    running.delete(child);
    this.child = undefined;
  }
}

/** Runs a command to completion; its output goes to a log. */
export function run(
  workspace: Workspace,
  name: string,
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    running.add(child);
    let output = '';
    const collect = (chunk: Buffer) => (output += chunk.toString());
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', reject);
    child.on('close', (code) => {
      running.delete(child);
      const safe = workspace.redact(output);
      fs.appendFileSync(workspace.logFile(name), safe);
      if (code === 0) resolve();
      else reject(new Error(`${name} exited ${code}:\n${safe.slice(-3000)}`));
    });
  });
}

export interface Database {
  url: (database: string) => string;
  connect: (database: string, searchPath?: string) => Promise<Client>;
  remove: () => void;
}

/**
 * The loopback port Docker published. Anything else is an error: with no port,
 * `pg` would fall back to 5432, and so to whatever server listens there.
 */
function publishedPort(result: SpawnSyncReturns<string>): number {
  const found = /^127\.0\.0\.1:(\d+)$/.exec((result.stdout ?? '').trim());
  const port = Number(found?.[1]);
  if (result.status !== 0 || !(port >= 1 && port <= 65535)) {
    throw new Error(
      `docker port gave no loopback port (exit ${result.status}): ${result.stdout} ${result.stderr}`,
    );
  }
  return port;
}

/** A Postgres container of this run only, on a free loopback port. */
export async function startPostgres(
  workspace: Workspace,
  readyTimeoutMs = 60_000,
): Promise<Database> {
  const name = `flow-e2e-${randomBytes(4).toString('hex')}`;
  const password = workspace.secret(18);
  const docker = (args: string[]) =>
    spawnSync('docker', args, {
      encoding: 'utf8',
      env: { ...process.env, POSTGRES_PASSWORD: password },
    });
  const remove = () => {
    docker(['rm', '-f', '-v', name]);
  };
  // The caller gets `remove` only on success, so every failure removes here.
  try {
    const started = docker([
      'run',
      '-d',
      '--rm',
      '--name',
      name,
      '-e',
      'POSTGRES_PASSWORD',
      '-p',
      '127.0.0.1::5432',
      POSTGRES_IMAGE,
    ]);
    if (started.status !== 0) throw new Error(`docker run: ${started.stderr}`);
    const port = publishedPort(docker(['port', name, '5432/tcp']));
    const url = (database: string) =>
      `postgres://postgres:${password}@127.0.0.1:${port}/${database}`;
    const connect = async (database: string, searchPath?: string) => {
      const client = new Client({
        connectionString: url(database),
        ...(searchPath
          ? { options: `-c search_path=${searchPath},public` }
          : {}),
      });
      client.on('error', () => {});
      await client.connect();
      return client;
    };
    await until(
      'postgres',
      async () => {
        const client = await connect('postgres');
        await client.end();
        return true;
      },
      readyTimeoutMs,
    );
    return { url, connect, remove };
  } catch (err) {
    remove();
    throw err;
  }
}

export function killEverything(): void {
  for (const child of running) killGroup(child, 'SIGKILL');
  running.clear();
}

export interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: any;
}

/** A request to 127.0.0.1; `host` selects the tenant `home` resolves. */
export function request(
  port: number,
  method: string,
  urlPath: string,
  options: {
    host?: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
  } = {},
): Promise<Reply> {
  const body =
    options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: {
          accept: 'application/json',
          ...(options.host ? { host: options.host } : {}),
          ...(body
            ? {
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(body)),
              }
            : {}),
          ...options.headers,
        },
        timeout: options.timeoutMs ?? 60_000,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // not JSON
          }
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            body: parsed,
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`timeout: ${urlPath}`)));
    req.on('error', reject);
    req.end(body);
  });
}
