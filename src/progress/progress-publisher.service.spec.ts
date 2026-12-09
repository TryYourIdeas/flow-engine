import type { Pool } from 'pg';
import { ProgressPublisherService } from './progress-publisher.service';

// Unit test: the Pool is a fake, so this checks only what is sent to
// pg_notify. Real LISTEN/NOTIFY delivery is covered by the integration spec.
describe('ProgressPublisherService', () => {
  it('publishes the message as JSON on the run:<id> channel', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    const publisher = new ProgressPublisherService({
      query,
    } as unknown as Pool);

    await publisher.publish('job-123', {
      kind: 'token',
      nodeId: 'llm-1',
      token: 'Hi',
    });

    expect(query).toHaveBeenCalledWith('SELECT pg_notify($1, $2)', [
      'run:job-123',
      JSON.stringify({ kind: 'token', nodeId: 'llm-1', token: 'Hi' }),
    ]);
  });

  it('passes quotes and backslashes through as a JSON payload unchanged', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    const publisher = new ProgressPublisherService({
      query,
    } as unknown as Pool);
    const tricky = `it's a "test" \\ with 'quotes' and \\backslashes\\`;

    await publisher.publish('job-456', {
      kind: 'token',
      nodeId: 'llm-1',
      token: tricky,
    });

    const [, params] = query.mock.calls[0] as [string, [string, string]];
    expect(params[0]).toBe('run:job-456');
    expect(JSON.parse(params[1])).toEqual({
      kind: 'token',
      nodeId: 'llm-1',
      token: tricky,
    });
  });

  describe('size limits', () => {
    const field = (key: string, value?: unknown) => ({
      key,
      label: key,
      type: 'string' as const,
      required: false,
      ...(value === undefined ? {} : { value }),
    });
    const waiting = (fields: ReturnType<typeof field>[]) =>
      ({
        kind: 'waiting_for_input',
        nodeId: 'f',
        prompt: 'Fill',
        fields,
        assigneeMode: 'launcher',
      }) as const;
    const published = async (
      message: Parameters<ProgressPublisherService['publish']>[1],
    ) => {
      const query = jest.fn().mockResolvedValue({ rows: [] });
      await new ProgressPublisherService({ query } as unknown as Pool).publish(
        'j',
        message,
      );
      const [, params] = query.mock.calls[0] as [string, [string, string]];
      return {
        payload: params[1],
        parsed: JSON.parse(params[1]) as Record<string, unknown>,
      };
    };

    it('cuts an error text to 1000 characters', async () => {
      const { parsed } = await published({
        kind: 'error',
        message: 'x'.repeat(5000),
      });
      expect((parsed.message as string).length).toBe(1000);
    });

    it('publishes a small waiting_for_input unchanged', async () => {
      const message = waiting([field('a', 'short')]);
      const { payload } = await published(message);
      expect(payload).toBe(JSON.stringify(message));
    });

    it('publishes an oversize waiting_for_input without field values, and leaves the original intact', async () => {
      const message = waiting([
        field('a', 'v'.repeat(7000)),
        field('b', 'w'.repeat(2000)),
      ]);
      const { payload, parsed } = await published(message);
      expect(Buffer.byteLength(payload)).toBeLessThan(7800);
      const fields = parsed.fields as Array<Record<string, unknown>>;
      expect(fields.map((f) => f.key)).toEqual(['a', 'b']);
      expect(fields.every((f) => !('value' in f))).toBe(true);
      expect(message.fields[0]).toHaveProperty('value', 'v'.repeat(7000));
    });

    it('publishes a minimal waiting_for_input when the prompt and labels alone are too large', async () => {
      const big = field('a', 'v');
      const message = {
        ...waiting([{ ...big, label: 'L'.repeat(4000) }, field('b', 'w')]),
        prompt: 'P'.repeat(6000),
        assigneeUserId: 'u1',
      } as const;
      const { payload, parsed } = await published(message);
      expect(Buffer.byteLength(payload)).toBeLessThan(7800);
      expect(parsed).toMatchObject({
        kind: 'waiting_for_input',
        nodeId: 'f',
        assigneeMode: 'launcher',
        assigneeUserId: 'u1',
        fields: [],
      });
    });
  });
});
