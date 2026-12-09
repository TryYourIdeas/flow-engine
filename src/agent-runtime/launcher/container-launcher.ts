import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { AgentConfig } from '../../config/config';
import { DockerApi } from './docker-api';

export interface StartSpec {
  tenant: string;
  agentId: string;
  description: string;
  systemPrompt: string;
  runSecret: string;
  apiKey: string;
  model: string;
  /** Null means the provider's default endpoint: the variable is left out. */
  baseUrl: string | null;
  maxRunSec: number;
  debug: boolean;
  /** For tests only, never set by the engine: more files in the run folder, more environment. */
  extraFiles?: Record<string, string>;
  extraEnv?: Record<string, string>;
}

export interface RunningContainer {
  id: string;
  name: string;
  networkId: string;
  /** The run folder on the host. */
  dir: string;
  /** Where the engine reaches the container: `http://<ip>:8080`. */
  address: string;
}

export interface ContainerLauncherPort {
  start(spec: StartSpec): Promise<RunningContainer>;
  /** Removes container, network and folder, each even if another fails. Gone things are ignored. */
  stop(container: RunningContainer): Promise<void>;
  /** Removes what an earlier process of this instance left behind. */
  removeLeftovers(): Promise<void>;
}

export class LauncherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LauncherError';
  }
}

const LABEL = 'tryyourideas.flow-engine';
const MOUNT = '/run/agent';
const PORT = 8080;

export class ContainerLauncher implements ContainerLauncherPort {
  private readonly logger = new Logger(ContainerLauncher.name);
  private readonly docker: DockerApi;

  constructor(
    private readonly cfg: AgentConfig,
    private readonly uid: number = process.getuid?.() ?? 1000,
    private readonly gid: number = process.getgid?.() ?? 1000,
  ) {
    this.docker = new DockerApi(cfg.dockerSocket);
  }

  private get labels() {
    return { [LABEL]: this.cfg.instance };
  }

  async start(spec: StartSpec): Promise<RunningContainer> {
    const suffix = randomBytes(6).toString('hex');
    const name = `agent-${this.cfg.instance}-${suffix}`.slice(0, 63);
    const dir = join(this.cfg.runDir, `${this.cfg.instance}-${suffix}`);
    let networkId: string | null = null;
    let containerId: string | null = null;
    try {
      this.writeFiles(dir, spec);
      ({ Id: networkId } = await this.docker.ok<{ Id: string }>(
        'create a network',
        'POST',
        '/networks/create',
        { Name: name, Driver: 'bridge', Labels: this.labels },
      ));
      ({ Id: containerId } = await this.docker.ok<{ Id: string }>(
        'create a container',
        'POST',
        `/containers/create?name=${encodeURIComponent(name)}`,
        this.createBody(spec, name, dir),
      ));
      await this.docker.ok(
        'start the container',
        'POST',
        `/containers/${containerId}/start`,
      );
      const inspected = await this.docker.ok<{
        NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
      }>('inspect the container', 'GET', `/containers/${containerId}/json`);
      const ip = inspected.NetworkSettings?.Networks?.[name]?.IPAddress;
      if (!ip)
        throw new LauncherError('the container has no address on its network');
      return {
        id: containerId,
        name,
        networkId,
        dir,
        address: `http://${ip}:${PORT}`,
      };
    } catch (error) {
      // Anything made so far goes, so a failed start leaves nothing behind.
      await this.removeAll({ id: containerId, networkId, dir }).catch(
        () => undefined,
      );
      throw error;
    }
  }

  private writeFiles(dir: string, spec: StartSpec): void {
    mkdirSync(dir, { mode: 0o700 });
    const files: Record<string, string> = {
      'system-prompt': spec.systemPrompt,
      'run-secret': spec.runSecret,
      'api-key': spec.apiKey,
      ...spec.extraFiles,
    };
    for (const [file, content] of Object.entries(files)) {
      writeFileSync(join(dir, file), content, { mode: 0o600 });
    }
  }

  private createBody(spec: StartSpec, name: string, dir: string) {
    const env: Record<string, string> = {
      AGENT_ID: spec.agentId,
      TENANT_ID: spec.tenant,
      AGENT_DESCRIPTION: spec.description,
      AGENT_SYSTEM_PROMPT_FILE: `${MOUNT}/system-prompt`,
      A2A_RUN_SECRET_FILE: `${MOUNT}/run-secret`,
      ANTHROPIC_API_KEY_FILE: `${MOUNT}/api-key`,
      ANTHROPIC_MODEL: spec.model,
      PUBLIC_BASE_URL: `http://${name}:${PORT}`,
      AGENT_MAX_RUN_SEC: String(spec.maxRunSec),
      NUXT_ADD_DEBUG_LOGS: spec.debug ? 'true' : 'false',
      ...spec.extraEnv,
    };
    // An unset variable means the default endpoint; an empty one is an error.
    if (spec.baseUrl) env.ANTHROPIC_BASE_URL = spec.baseUrl;
    return {
      Image: this.cfg.image,
      User: `${this.uid}:${this.gid}`,
      Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
      Labels: this.labels,
      HostConfig: {
        NetworkMode: name,
        Binds: [`${dir}:${MOUNT}:ro`],
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        Memory: this.cfg.memoryBytes,
        NanoCpus: Math.round(this.cfg.cpus * 1_000_000_000),
        PidsLimit: this.cfg.pidsLimit,
        RestartPolicy: { Name: 'no' },
      },
    };
  }

  async stop(c: RunningContainer): Promise<void> {
    await this.removeAll(c);
  }

  /** Each removal is tried even if an earlier one failed; the first failure is reported at the end. */
  private async removeAll(c: {
    id: string | null;
    networkId: string | null;
    dir: string;
  }): Promise<void> {
    let failure: unknown;
    const attempt = async (work: () => unknown) => {
      try {
        await work();
      } catch (error) {
        failure ??= error;
      }
    };
    if (c.id) {
      await attempt(() =>
        this.docker.ok(
          'remove the container',
          'DELETE',
          `/containers/${c.id}?force=true`,
          undefined,
          [404],
        ),
      );
    }
    if (c.networkId) {
      await attempt(() =>
        this.docker.ok(
          'remove the network',
          'DELETE',
          `/networks/${c.networkId}`,
          undefined,
          [404],
        ),
      );
    }
    await attempt(() => rmSync(c.dir, { recursive: true, force: true }));
    if (failure)
      throw failure instanceof Error ? failure : new Error('cleanup failed');
  }

  async removeLeftovers(): Promise<void> {
    const filters = encodeURIComponent(
      JSON.stringify({ label: [`${LABEL}=${this.cfg.instance}`] }),
    );
    const containers = await this.docker.ok<Array<{ Id: string }>>(
      'list containers',
      'GET',
      `/containers/json?all=true&filters=${filters}`,
    );
    for (const { Id } of containers ?? []) {
      await this.docker.ok(
        'remove a container',
        'DELETE',
        `/containers/${Id}?force=true`,
        undefined,
        [404],
      );
    }
    const networks = await this.docker.ok<Array<{ Id: string }>>(
      'list networks',
      'GET',
      `/networks?filters=${filters}`,
    );
    for (const { Id } of networks ?? []) {
      await this.docker.ok(
        'remove a network',
        'DELETE',
        `/networks/${Id}`,
        undefined,
        [404],
      );
    }
    // Exactly `<instance>-<12 hex>`: an engine named `prod-2` is not `prod`'s.
    // A fresh server has no run folder yet: create it, private to the engine.
    mkdirSync(this.cfg.runDir, { recursive: true, mode: 0o700 });
    const own = new RegExp(
      `^${this.cfg.instance.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[0-9a-f]{12}$`,
    );
    let removed = 0;
    for (const entry of readdirSync(this.cfg.runDir)) {
      if (!own.test(entry)) continue;
      rmSync(join(this.cfg.runDir, entry), { recursive: true, force: true });
      removed += 1;
    }
    this.logger.log(
      `leftovers removed: instance=${this.cfg.instance} containers=${containers?.length ?? 0} networks=${networks?.length ?? 0} folders=${removed}`,
    );
  }
}
