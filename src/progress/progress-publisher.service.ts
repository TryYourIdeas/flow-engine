import { Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import type { WorkerMessage } from '../worker/worker-messages.types';

// Postgres refuses a NOTIFY payload of 8000 bytes or more.
const MAX_PAYLOAD_BYTES = 7800;
const MAX_ERROR_CHARS = 1000;

/**
 * Returns what to publish for a message: an error text is cut, and a
 * waiting_for_input too large for a notification loses its field values (the
 * inbox task, written from the original, still holds them). Always works on a
 * copy, never on the object the caller keeps using.
 */
function fitNotification(message: WorkerMessage): WorkerMessage {
  if (message.kind === 'error') {
    return message.message.length > MAX_ERROR_CHARS
      ? { ...message, message: message.message.slice(0, MAX_ERROR_CHARS) }
      : message;
  }
  if (
    message.kind === 'waiting_for_input' &&
    Buffer.byteLength(JSON.stringify(message)) > MAX_PAYLOAD_BYTES
  ) {
    return {
      ...message,
      fields: message.fields.map((field) => {
        const { value: _value, ...rest } = field;
        void _value;
        return rest;
      }),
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
