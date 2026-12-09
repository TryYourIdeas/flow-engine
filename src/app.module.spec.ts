import { Logger } from '@nestjs/common';
import { AppModule } from './app.module';
import type { WorkerRunnerService } from './worker/worker-runner.service';
import type { EngineConfig } from './config/config';
import type { ExecutionOrchestratorService } from './orchestrator/execution-orchestrator.service';

// The two poll loops, driven with fake timers and a fake orchestrator. The
// module's pools never connect here: nothing queries them.

describe('AppModule poll loops', () => {
  const never = () => new Promise<boolean>(() => {});
  const idle = () => Promise.resolve(false);

  function build(
    processNext: () => Promise<boolean>,
    processNextLifecycle: () => Promise<boolean>,
  ) {
    const orchestrator = {
      processNext: jest.fn(processNext),
      processNextLifecycle: jest.fn(processNextLifecycle),
    };
    const module = new AppModule(
      orchestrator as unknown as ExecutionOrchestratorService,
      { agent: null } as unknown as EngineConfig,
      {
        start: jest.fn(),
        stop: jest.fn(),
        removeLeftovers: jest.fn(),
      },
      {
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as WorkerRunnerService,
    );
    return { orchestrator, module };
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  // onModuleDestroy ends the shared pools, which can happen only once per
  // process, so only the last test calls it.

  it('keeps polling runs while the lifecycle iteration never returns', async () => {
    const { orchestrator, module } = build(idle, never);

    await module.onModuleInit();
    await jest.advanceTimersByTimeAsync(3000);

    expect(orchestrator.processNextLifecycle).toHaveBeenCalledTimes(1);
    expect(orchestrator.processNext).toHaveBeenCalledTimes(4);
  });

  it('keeps polling lifecycle jobs while a run never returns', async () => {
    const { orchestrator, module } = build(never, idle);

    await module.onModuleInit();
    await jest.advanceTimersByTimeAsync(3000);

    expect(orchestrator.processNext).toHaveBeenCalledTimes(1);
    expect(orchestrator.processNextLifecycle).toHaveBeenCalledTimes(4);
  });

  it('logs a failed lifecycle iteration, keeps polling, and stops on shutdown', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { orchestrator, module } = build(idle, () =>
      Promise.reject(
        new Error('Failed query', { cause: new Error('no such column') }),
      ),
    );

    await module.onModuleInit();
    await jest.advanceTimersByTimeAsync(1000);

    expect(orchestrator.processNextLifecycle).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(
      'lifecycle loop iteration failed: Failed query | cause: no such column',
      expect.any(String),
    );

    await module.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(5000);

    expect(orchestrator.processNextLifecycle).toHaveBeenCalledTimes(2);
    expect(orchestrator.processNext).toHaveBeenCalledTimes(2);
  });
});
