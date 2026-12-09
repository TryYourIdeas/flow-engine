import { Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import type { WorkerMessage } from '../worker/worker-messages.types';

// Postgres refuses a NOTIFY payload of 8000 bytes or more.
const MAX_PAYLOAD_BYTES = 7800;
const MAX_ERROR_CHARS = 1000;

/**
 * Returns what to publish for a message: an error text is cut, and a
 * waiting_for_input too large for a notification loses its field values, and
 * then its prompt and fields if that is still too large (the inbox task,
 * written from the original, still holds them). Always works on a
 * copy, never on the object the caller keeps using.
 */
const size = (message: WorkerMessage): number =>
  Buffer.byteLength(JSON.stringify(message));

function fitNotification(message: WorkerMessage): WorkerMessage {
  if (message.kind === 'error') {
    return message.message.length > MAX_ERROR_CHARS
      ? { ...message, message: message.message.slice(0, MAX_ERROR_CHARS) }
      : message;
  }
  if (
    message.kind === 'waiting_for_input' &&
    size(message) > MAX_PAYLOAD_BYTES
  ) {
    const withoutValues: WorkerMessage = {
      ...message,
      fields: message.fields.map((field) => {
        const { value: _value, ...rest } = field;
        void _value;
        return rest;
      }),
    };
    if (size(withoutValues) <= MAX_PAYLOAD_BYTES) return withoutValues;
    // The prompt and labels alone are too large: publish only what identifies
    // the waiting step. The inbox task still holds the full form.
    return {
      kind: 'waiting_for_input',
      nodeId: message.nodeId,
      prompt: '',
      fields: [],
      assigneeMode: message.assigneeMode,
      ...(message.assigneeUserId
        ? { assigneeUserId: message.assigneeUserId }
        : {}),
    };
  }
  return message;
}

@Injectable()
export class ProgressPublisherService {
  constructor(private readonly pool: Pool) {}

  async publish(runId: string, message: WorkerMessage): Promise<void> {
    const channel = `run:${runId}`;
    const payload = JSON.stringify(fitNotification(message));
    await this.pool.query('SELECT pg_notify($1, $2)', [channel, payload]);
  }
}
