import { inspect } from 'node:util';

// Drizzle wraps driver errors as "Failed query: ..." and keeps the real
// Postgres error (code, detail, message) on `cause`. Surface it so the log
// names the actual failure instead of only the wrapper message.
export function describeCause(err: unknown): string {
  const cause = (err as { cause?: unknown } | null)?.cause;
  if (cause === undefined) return '';
  if (cause instanceof Error) {
    const { code, detail } = cause as { code?: string; detail?: string };
    return ` | cause: ${cause.message}${code ? ` (code=${code})` : ''}${detail ? ` detail=${detail}` : ''}`;
  }
  return ` | cause: ${inspect(cause)}`;
}
