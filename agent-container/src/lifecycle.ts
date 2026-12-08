export type Readiness = { status: 200 } | { status: 503; code: 'STARTING' | 'MODEL_AUTH_FAILED' | 'AGENT_SHUTDOWN' }

/** Whether the agent is ready, and when it should exit for lack of work. */
export class Lifecycle {
  private model: 'starting' | 'ready' | 'auth_failed' = 'starting'
  private stopped = false
  private idle?: NodeJS.Timeout

  constructor(private readonly options: { idleTimeoutMs: number; exit(): void }) {
    this.wait()
  }

  private wait(): void {
    clearTimeout(this.idle)
    this.idle = setTimeout(() => this.options.exit(), this.options.idleTimeoutMs)
  }

  probed(state: 'ready' | 'auth_failed'): void {
    // A task may already have learned that the key is refused.
    if (this.model !== 'auth_failed') this.model = state
  }

  authFailed(): void {
    this.model = 'auth_failed'
  }

  stopping(): void {
    this.stopped = true
    clearTimeout(this.idle)
  }

  isStopping(): boolean {
    return this.stopped
  }

  taskStarted(): void {
    clearTimeout(this.idle)
  }

  taskEnded(): void {
    if (!this.stopped) this.wait()
  }

  readiness(): Readiness {
    if (this.stopped) return { status: 503, code: 'AGENT_SHUTDOWN' }
    if (this.model === 'ready') return { status: 200 }
    return { status: 503, code: this.model === 'starting' ? 'STARTING' : 'MODEL_AUTH_FAILED' }
  }
}
