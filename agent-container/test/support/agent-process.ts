import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

export const API_KEY = 'sk-ant-PROCESS-KEY'
export const PROMPT = 'You are PROMPT-MARKER. Reconcile {braces} stay.\n'

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  return port
}

/**
 * Starts the built agent with its three files. Resolves once it has an answer from the model probe, or has exited.
 * An `env` value of `undefined` removes that variable.
 */
export async function startAgent(fakeUrl: string, caPath: string, env: Record<string, string | undefined> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-run-'))
  const file = (name: string, content: string) => {
    writeFileSync(join(dir, name), content)
    return join(dir, name)
  }
  const secret = `run-secret-${Math.random().toString(36).slice(2)}`.padEnd(40, 'x')
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`

  const child = spawn(process.execPath, [fileURLToPath(new URL('../../dist/main.js', import.meta.url))], {
    env: {
      PATH: process.env.PATH,
      NODE_EXTRA_CA_CERTS: caPath,
      AGENT_ID: 'reconciler-v1-0-0',
      TENANT_ID: 'acme',
      AGENT_DESCRIPTION: 'Reconciles invoices',
      AGENT_SYSTEM_PROMPT_FILE: file('prompt', PROMPT),
      A2A_RUN_SECRET_FILE: file('secret', `${secret}\n`),
      ANTHROPIC_API_KEY_FILE: file('key', `${API_KEY}\n`),
      ANTHROPIC_BASE_URL: fakeUrl,
      ANTHROPIC_MODEL: 'claude-x',
      PUBLIC_BASE_URL: base,
      PORT: String(port),
      ...env,
    },
  })
  let output = ''
  child.stdout.on('data', (chunk) => (output += chunk))
  child.stderr.on('data', (chunk) => (output += chunk))
  const exited = new Promise<number>((resolve) => child.on('close', (code) => resolve(code ?? -1)))

  let running = true
  void exited.then(() => (running = false))
  for (let attempt = 0; running && attempt < 600; attempt++) {
    const response = await fetch(`${base}/readyz`).catch(() => undefined)
    if (response?.status === 200) break
    if (response && ((await response.json()) as { code: string }).code !== 'STARTING') break
    await sleep(25)
  }

  return {
    base,
    secret,
    logs: () => output,
    exited,
    stop: (signal: NodeJS.Signals = 'SIGTERM') => {
      child.kill(signal)
      return exited
    },
  }
}
export type AgentProcess = Awaited<ReturnType<typeof startAgent>>
