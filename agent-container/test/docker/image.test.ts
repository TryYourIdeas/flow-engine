import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { collect, rpc, textMessage } from '../support/a2a.js'
import { makeTestCerts } from '../support/certs.js'
import { startFake, type Fake } from '../support/fake-anthropic.js'

const IMAGE = 'agent-container:test'
const SECRET = 'DOCKER-RUN-SECRET'.padEnd(40, 'x')
const KEY = 'sk-ant-DOCKER-KEY'
const PROMPT = 'You are DOCKER-PROMPT.'
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

const certs = makeTestCerts()
let fake: Fake
let container = ''
let base = ''

beforeAll(async () => {
  docker('build', '-q', '-t', IMAGE, fileURLToPath(new URL('../..', import.meta.url)))
  fake = await startFake(certs, { host: '0.0.0.0' })

  const dir = mkdtempSync(join(tmpdir(), 'agent-docker-'))
  // Mounted files must be readable by the image's user (uid 1000).
  const mount = (name: string, content: string) => {
    writeFileSync(join(dir, name), content)
    chmodSync(join(dir, name), 0o644)
    return ['-v', `${join(dir, name)}:/run/agent/${name}:ro`]
  }
  copyFileSync(certs.caPath, join(dir, 'ca-copy'))
  const env = {
    AGENT_ID: 'reconciler-v1-0-0',
    TENANT_ID: 'acme',
    AGENT_DESCRIPTION: 'Reconciles invoices',
    AGENT_SYSTEM_PROMPT_FILE: '/run/agent/prompt',
    A2A_RUN_SECRET_FILE: '/run/agent/secret',
    ANTHROPIC_API_KEY_FILE: '/run/agent/key',
    ANTHROPIC_BASE_URL: `https://host.docker.internal:${fake.port}`,
    ANTHROPIC_MODEL: 'claude-x',
    PUBLIC_BASE_URL: 'http://agent:9090',
    // Not the default, so the health check has to follow the setting.
    PORT: '9090',
    NODE_EXTRA_CA_CERTS: '/run/agent/ca.pem',
  }
  container = docker(
    'run', '-d', '--read-only', '--add-host', 'host.docker.internal:host-gateway', '-p', '127.0.0.1::9090',
    ...mount('prompt', PROMPT),
    ...mount('secret', SECRET),
    ...mount('key', KEY),
    '-v', `${certs.caPath}:/run/agent/ca.pem:ro`,
    ...Object.entries(env).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
    IMAGE,
  )
  base = `http://${docker('port', container, '9090/tcp').split('\n')[0]}`
  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await fetch(`${base}/readyz`).catch(() => undefined))?.status === 200) return
    await sleep(50)
  }
  throw new Error(`the container did not become ready:\n${docker('logs', container)}`)
})

afterAll(async () => {
  if (container) docker('rm', '-f', container)
  await fake?.close()
  docker('rmi', '-f', IMAGE)
})

describe('the image', () => {
  it('completes a call with a read-only filesystem', async () => {
    const events = await collect(await rpc(base, 'SendStreamingMessage', textMessage('hi'), { secret: SECRET }))
    expect(events.at(-1).statusUpdate.status.state).toBe('TASK_STATE_COMPLETED')
    expect(fake.calls()).toHaveLength(1)
  })

  it('does not run as root', () => {
    expect(docker('exec', container, 'id', '-u')).not.toBe('0')
  })

  it('shows no secret, key or prompt to docker inspect', () => {
    const inspected = docker('inspect', container) + docker('image', 'inspect', IMAGE) + docker('history', '--no-trunc', IMAGE)
    for (const hidden of [SECRET, KEY, 'DOCKER-PROMPT']) expect(inspected).not.toContain(hidden)
  })

  it('holds only what it needs to run', () => {
    const files = docker('run', '--rm', '--entrypoint', 'sh', IMAGE, '-c', 'ls -A /app; find /app -name ".env*" -not -path "*/node_modules/*"')
    expect(files.split('\n').sort()).toEqual(['dist', 'node_modules', 'package-lock.json', 'package.json'])
    const tools = docker('run', '--rm', '--entrypoint', 'sh', IMAGE, '-c', 'ls /app/node_modules')
    for (const dev of ['vitest', 'typescript', 'undici']) expect(tools.split('\n')).not.toContain(dev)
  })

  it('reports itself healthy to Docker', async () => {
    await vi.waitFor(() => expect(docker('inspect', '--format', '{{.State.Health.Status}}', container)).toBe('healthy'), {
      timeout: 30_000,
      interval: 500,
    })
  })

  it('stops cleanly', () => {
    docker('stop', container)
    expect(docker('inspect', '--format', '{{.State.ExitCode}}', container)).toBe('0')
  })
})
