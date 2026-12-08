// The phase 3 scenarios against the image, started with compose.yaml. One agent runs one task, so each has its own.
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { collect, rpc, sseEvents, textMessage } from '../support/a2a.js'
import { makeTestCerts } from '../support/certs.js'
import { say, startFake, type Fake, type FakeBlock, type Script } from '../support/fake-anthropic.js'

const root = fileURLToPath(new URL('../..', import.meta.url))
const SECRET = 'COMPOSE-RUN-SECRET'.padEnd(40, 'x')
const certs = makeTestCerts()
// Everything the agent reads, in one folder it can read as uid 1000.
const dir = mkdtempSync(join(tmpdir(), 'agent-compose-'))
const envFile = join(dir, 'compose.env')
let fake: Fake

const compose = (...args: string[]) =>
  execFileSync(
    'docker',
    ['compose', '-p', 'agent-compose-test', '--env-file', envFile, '-f', 'compose.yaml', '-f', 'test/docker/compose.test.yaml', ...args],
    // Only what Docker needs, so that nothing in the caller's shell overrides the env file.
    { cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: process.env.DOCKER_HOST } },
  ).trim()

beforeAll(async () => {
  fake = await startFake(certs, { host: '0.0.0.0' })
  const file = (name: string, content: string) => {
    writeFileSync(join(dir, name), content)
    chmodSync(join(dir, name), 0o644)
  }
  chmodSync(dir, 0o755)
  file('system-prompt', 'You are a test agent.')
  file('run-secret', SECRET)
  file('api-key', 'sk-ant-COMPOSE')
  copyFileSync(certs.caPath, join(dir, 'ca.pem'))
  chmodSync(join(dir, 'ca.pem'), 0o644)
  writeFileSync(
    envFile,
    [
      `AGENT_RUN_DIR=${dir}`,
      'AGENT_HOST_PORT=0',
      'AGENT_ID=reconciler-v1-0-0',
      'TENANT_ID=acme',
      'AGENT_DESCRIPTION=Reconciles invoices',
      `ANTHROPIC_BASE_URL=https://host.docker.internal:${fake.port}`,
      'ANTHROPIC_MODEL=claude-x',
      'PUBLIC_BASE_URL=http://agent:8080',
    ].join('\n'),
  )
  compose('build', '-q')
})

afterAll(async () => {
  await fake?.close()
  compose('down', '--rmi', 'local', '--timeout', '1')
})

let base = ''
beforeEach(async () => {
  fake.reset()
  compose('up', '-d', '--force-recreate')
  base = `http://${compose('port', 'agent', '8080')}`
  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await fetch(`${base}/readyz`).catch(() => undefined))?.status === 200) return
    await sleep(50)
  }
  throw new Error(`the agent did not become ready:\n${compose('logs')}`)
})
afterEach(() => void compose('down', '--timeout', '1'))

const send = async (method: string, params: unknown) => (await rpc(base, method, params, { secret: SECRET })).json() as Promise<any>
const stream = () => rpc(base, 'SendStreamingMessage', textMessage('hi'), { secret: SECRET })
const tool = (name: string, input: object): Script => ({ kind: 'message', blocks: [{ type: 'tool_use', id: 't1', name, input } as FakeBlock], stopReason: 'tool_use' })
const slow: Script = { kind: 'message', blocks: [{ type: 'text', text: 'x'.repeat(200) }], stopReason: 'end_turn', chunkSize: 1, delayMs: 100 }

/** Starts a task that stays running, and returns its id and the rest of its events. */
async function running() {
  fake.script(slow)
  const events = sseEvents(await stream())
  const id: string = (await events.next()).value.task.id
  await expect.poll(() => fake.calls().length).toBe(1)
  return { id, events }
}

describe('the agent started with compose', () => {
  it('completes SendMessage', async () => {
    fake.script(say('done'))
    const { result } = await send('SendMessage', textMessage('hi'))
    expect(result.task.status.state).toBe('TASK_STATE_COMPLETED')
  })

  it('completes by streaming', async () => {
    const events = await collect(await stream())
    expect(events.at(-1).statusUpdate.status.state).toBe('TASK_STATE_COMPLETED')
  })

  it('cancels', async () => {
    const { id } = await running()
    expect((await send('CancelTask', { id })).result.status.state).toBe('TASK_STATE_CANCELED')
  })

  it('asks for input', async () => {
    fake.script(tool('request_input', { question: 'Which PO?' }))
    const { result } = await send('SendMessage', textMessage('hi'))
    expect(result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED')
    expect(result.task.status.message.parts[0]).toMatchObject({ text: 'Which PO?' })
  })

  it('rejects', async () => {
    fake.script(tool('decline_request', { reason: 'Not my task.' }))
    const { result } = await send('SendMessage', textMessage('hi'))
    expect(result.task.status.state).toBe('TASK_STATE_REJECTED')
  })

  it('fails with a code', async () => {
    fake.script({ kind: 'error', status: 400, type: 'invalid_request_error' })
    const { result } = await send('SendMessage', textMessage('hi'))
    expect(result.task.status.state).toBe('TASK_STATE_FAILED')
    expect(result.task.status.message.metadata['tryyourideas.com/error'].code).toBe('MODEL_REQUEST_INVALID')
  })

  it('ends the task and exits 0 when stopped', async () => {
    const { events } = await running()
    const container = compose('ps', '-q', 'agent')
    const rest: any[] = []
    const drained = (async () => {
      for await (const event of events) rest.push(event)
    })()
    // Asynchronous, so that the stream keeps being read while the container stops.
    await promisify(execFile)('docker', ['stop', container])
    await drained
    expect(rest.at(-1).statusUpdate.status.message.metadata['tryyourideas.com/error'].code).toBe('AGENT_SHUTDOWN')
    expect(execFileSync('docker', ['inspect', '--format', '{{.State.ExitCode}}', container], { encoding: 'utf-8' }).trim()).toBe('0')
  })
})

describe('compose.yaml', () => {
  // An empty base URL is a configuration error, so an unset one must not reach the container at all.
  it('passes on no variable that is not set', () => {
    const withoutBase = join(dir, 'without-base.env')
    writeFileSync(withoutBase, readFileSync(envFile, 'utf-8').replace(/^ANTHROPIC_BASE_URL=.*$/m, ''))
    const names = execFileSync(
      'docker',
      ['compose', '-p', 'agent-compose-test', '--env-file', withoutBase, '-f', 'compose.yaml', '-f', 'test/docker/compose.test.yaml', 'run', '--rm', '-T', 'agent', 'env'],
      { cwd: root, encoding: 'utf-8', env: { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: process.env.DOCKER_HOST } },
    )
      .split('\n')
      .map((line) => line.split('=')[0])
    expect(names).toContain('ANTHROPIC_MODEL')
    for (const unset of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_THINKING', 'PORT']) expect(names).not.toContain(unset)
  })
})

