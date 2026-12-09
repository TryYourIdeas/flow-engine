/** A failure with a reason safe to log and store: never the token or the prompt. */
export class PromptFetchError extends Error {
  constructor(
    message: string,
    /** HTTP status of home's answer, or null when there was none. */
    readonly status: number | null,
  ) {
    super(message);
    this.name = 'PromptFetchError';
  }
}

/** Reads the agent's own published prompt from home with the agent's access token. */
export async function fetchAgentPrompt(
  a: { homeUrl: string; token: string; timeoutMs: number },
  fetchImpl: typeof fetch = fetch,
): Promise<{ content: string; version: number }> {
  let response: Response;
  try {
    response = await fetchImpl(
      `${a.homeUrl.replace(/\/+$/, '')}/api/agent-runtime/prompt`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${a.token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(a.timeoutMs),
      },
    );
  } catch {
    // The underlying error can quote header values: it is not forwarded.
    throw new PromptFetchError('home could not be reached', null);
  }
  if (!response.ok) {
    throw new PromptFetchError(
      `home refused the prompt (HTTP ${response.status})`,
      response.status,
    );
  }
  let body: { content?: unknown; version?: unknown } | null;
  try {
    body = (await response.json()) as typeof body;
  } catch {
    body = null;
  }
  if (
    !body ||
    typeof body.content !== 'string' ||
    body.content === '' ||
    typeof body.version !== 'number' ||
    !Number.isInteger(body.version)
  ) {
    throw new PromptFetchError(
      'home answered with an unusable prompt',
      response.status,
    );
  }
  return { content: body.content, version: body.version };
}
