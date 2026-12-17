// The only place that talks HTTP to the cloud server. It never throws: every failure is a CloudResult.
export type CloudResult =
  | { kind: 'ok'; status: number; body: unknown }
  | { kind: 'http'; status: number; error: string; field?: string }
  | { kind: 'network'; message: string };

export type CloudRequest = {
  server: string;
  method: 'POST' | 'DELETE';
  path: string;
  token?: string;
  body?: unknown;
  timeoutMs: number;
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export async function cloudRequest(opts: CloudRequest): Promise<CloudResult> {
  try {
    const headers: Record<string, string> = {};
    if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(new URL(opts.path, opts.server), {
      method: opts.method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      // A redirect is a failure: the server never moves, and a 204 from elsewhere must not move the ledger.
      redirect: 'error',
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    const text = await res.text();
    const parsed = text === '' ? undefined : parseJson(text);
    if (res.ok) return { kind: 'ok', status: res.status, body: parsed ?? null };
    const { error: code, field } = (parsed ?? {}) as { error?: unknown; field?: unknown };
    return {
      kind: 'http',
      status: res.status,
      error: typeof code === 'string' && code !== '' ? code : `http_${res.status}`,
      ...(typeof field === 'string' ? { field } : {}),
    };
  } catch (e) {
    return { kind: 'network', message: e instanceof Error ? e.message : String(e) };
  }
}

/** The server no longer accepts this repo's token: the engine stops sending from it. */
export function tokenRejected(res: CloudResult): boolean {
  return res.kind === 'http' && res.status === 401 && (res.error === 'token_revoked' || res.error === 'token_unknown');
}

/**
 * A server reached over plain `http://` on another host: the token and the
 * summaries would cross the network unencrypted. Loopback (`localhost`,
 * `127.x.x.x`, `[::1]`) is not, and neither is a URL that does not parse.
 */
export function plainHttpRemote(server: string): boolean {
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') return false;
  const host = url.hostname;
  return !(host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host));
}
