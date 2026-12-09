import { Client } from 'pg';
import { ProgressPublisherService } from './progress-publisher.service';
import { testDb } from '../db/test/seed';

describe('ProgressPublisherService', () => {
  const { pool } = testDb();
  const connectionString =
    process.env.DATABASE_URL ??
    'postgres://flow_engine:flow_engine@localhost:5433/flow_engine';

  afterAll(async () => {
    await pool.end();
  });

  it('publishes an event that a LISTEN client receives on run:<id>', async () => {
    const listener = new Client({ connectionString });
    listener.on('error', (err) => {
      console.error('test LISTEN client error:', err);
    });
    await listener.connect();
    await listener.query('LISTEN "run:job-123"');

    const received = new Promise<string>((resolve) => {
      listener.on('notification', (msg) => resolve(msg.payload ?? ''));
    });

    const publisher = new ProgressPublisherService(pool);
    await publisher.publish('job-123', {
      kind: 'token',
      nodeId: 'llm-1',
      token: 'Hi',
    });

    const payload = await received;
    expect(JSON.parse(payload)).toEqual({
      kind: 'token',
      nodeId: 'llm-1',
      token: 'Hi',
    });

    await listener.end();
  });

  it('publishes a token payload containing quotes and backslashes without corruption', async () => {
    const listener = new Client({ connectionString });
    listener.on('error', (err) => {
      console.error('test LISTEN client error:', err);
    });
    await listener.connect();
    await listener.query('LISTEN "run:job-456"');

    const received = new Promise<string>((resolve) => {
      listener.on('notification', (msg) => resolve(msg.payload ?? ''));
    });

    const publisher = new ProgressPublisherService(pool);
    const tricky = `it's a "test" \\ with 'quotes' and \\backslashes\\`;
    await publisher.publish('job-456', {
      kind: 'token',
      nodeId: 'llm-1',
      token: tricky,
    });

    const payload = await received;
    expect(JSON.parse(payload)).toEqual({
      kind: 'token',
      nodeId: 'llm-1',
      token: tricky,
    });

    await listener.end();
  });

  it('delivers a waiting_for_input of 7,900 bytes without its values, and a normal one with them', async () => {
    const listener = new Client({ connectionString });
    listener.on('error', () => undefined);
    await listener.connect();
    await listener.query('LISTEN "run:job-size"');
    const received: string[] = [];
    listener.on('notification', (msg) => received.push(msg.payload ?? ''));
    const waiting = (value: string) => ({
      kind: 'waiting_for_input' as const,
      nodeId: 'f',
      prompt: 'Fill',
      assigneeMode: 'launcher' as const,
      fields: [
        {
          key: 'a',
          label: 'A',
          type: 'string' as const,
          required: false,
          value,
        },
      ],
    });
    const publisher = new ProgressPublisherService(pool);
    await publisher.publish('job-size', waiting('x'.repeat(7750)));
    await publisher.publish('job-size', waiting('small'));
    for (let i = 0; i < 50 && received.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await listener.end();
    expect(received).toHaveLength(2);
    const [big, small] = received.map(
      (p) => JSON.parse(p) as { fields: Array<Record<string, unknown>> },
    );
    expect(big.fields[0]).not.toHaveProperty('value');
    expect(small.fields[0].value).toBe('small');
  });
});
