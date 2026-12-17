import { afterEach, describe, expect, test } from 'bun:test';
import { cloudRequest, plainHttpRemote } from '../../src/cloud/client.ts';

type Srv = ReturnType<typeof Bun.serve>;
const servers: Srv[] = [];
const serve = (fetch: (req: Request) => Response | Promise<Response>): Srv => {
  const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch });
  servers.push(s);
  return s;
};
afterEach(() => {
  while (servers.length) servers.pop()!.stop(true);
});
const url = (s: Srv) => `http://127.0.0.1:${s.port}`;

describe('cloudRequest', () => {
  test('a 204 is ok', async () => {
    const s = serve(() => new Response(null, { status: 204 }));
    const r = await cloudRequest({ server: url(s), method: 'DELETE', path: '/v1/x', timeoutMs: 2000 });
    expect(r).toEqual({ kind: 'ok', status: 204, body: null });
  });

  test('a 200 with a JSON body', async () => {
    const s = serve(() => Response.json({ a: 1 }));
    const r = await cloudRequest({ server: url(s), method: 'POST', path: '/v1/x', timeoutMs: 2000 });
    expect(r).toEqual({ kind: 'ok', status: 200, body: { a: 1 } });
  });

  test('a 401 with a code', async () => {
    const s = serve(() => Response.json({ error: 'unauthorized' }, { status: 401 }));
    const r = await cloudRequest({ server: url(s), method: 'POST', path: '/v1/x', timeoutMs: 2000 });
    expect(r).toEqual({ kind: 'http', status: 401, error: 'unauthorized' });
  });

  test('an error without a JSON body uses the generic code', async () => {
    const s = serve(() => new Response('boom', { status: 500 }));
    const r = await cloudRequest({ server: url(s), method: 'POST', path: '/v1/x', timeoutMs: 2000 });
    expect(r).toEqual({ kind: 'http', status: 500, error: 'http_500' });
  });

  test('a server that does not answer gives network at the time limit', async () => {
    const s = serve(() => new Promise<Response>(() => {}));
    const t0 = Date.now();
    const r = await cloudRequest({ server: url(s), method: 'POST', path: '/v1/x', timeoutMs: 200 });
    expect(r.kind).toBe('network');
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test('a redirect is a network failure, never the 204 it leads to', async () => {
    const hits: string[] = [];
    const s = serve((req) => {
      const path = new URL(req.url).pathname;
      hits.push(path);
      if (path === '/v1/ingest') return new Response(null, { status: 307, headers: { location: '/elsewhere' } });
      return new Response(null, { status: 204 });
    });
    const r = await cloudRequest({ server: url(s), method: 'POST', path: '/v1/ingest', token: 'tok', body: { schema: 1 }, timeoutMs: 2000 });
    expect(r.kind).toBe('network');
    expect(hits).toEqual(['/v1/ingest']);
  });

  test('a closed port gives network', async () => {
    const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
    const u = url(s);
    s.stop(true);
    const r = await cloudRequest({ server: u, method: 'POST', path: '/v1/x', timeoutMs: 2000 });
    expect(r.kind).toBe('network');
  });

  test('an invalid URL gives network without throwing', async () => {
    const r = await cloudRequest({ server: 'not a url', method: 'POST', path: '/v1/x', timeoutMs: 200 });
    expect(r.kind).toBe('network');
  });

  test('sends the bearer token and JSON', async () => {
    let seen = null as { method: string; path: string; auth: string | null; type: string | null; body: unknown } | null;
    const s = serve(async (req) => {
      seen = {
        method: req.method,
        path: new URL(req.url).pathname,
        auth: req.headers.get('authorization'),
        type: req.headers.get('content-type'),
        body: await req.json(),
      };
      return new Response(null, { status: 204 });
    });
    await cloudRequest({
      server: url(s),
      method: 'POST',
      path: '/v1/ingest',
      token: 'tok123',
      body: { schema: 1 },
      timeoutMs: 2000,
    });
    expect(seen).toEqual({
      method: 'POST',
      path: '/v1/ingest',
      auth: 'Bearer tok123',
      type: 'application/json',
      body: { schema: 1 },
    });
  });

  test('with no token or body no headers are sent', async () => {
    let seen = null as { auth: string | null; type: string | null } | null;
    const s = serve((req) => {
      seen = { auth: req.headers.get('authorization'), type: req.headers.get('content-type') };
      return new Response(null, { status: 204 });
    });
    await cloudRequest({ server: url(s), method: 'DELETE', path: '/v1/x', timeoutMs: 2000 });
    expect(seen).toEqual({ auth: null, type: null });
  });
});

describe('plainHttpRemote', () => {
  test('http to anything but this machine is plain text on the network', () => {
    expect(plainHttpRemote('http://cloud.example.com')).toBe(true);
    expect(plainHttpRemote('http://192.168.1.10:8080')).toBe(true);
    expect(plainHttpRemote('http://0.0.0.0:9')).toBe(true);
    expect(plainHttpRemote('HTTP://Cloud.Example.com/')).toBe(true);
  });

  test('https, or http to loopback, is not', () => {
    expect(plainHttpRemote('https://cloud.pipelines.start.cat')).toBe(false);
    expect(plainHttpRemote('http://127.0.0.1:9')).toBe(false);
    expect(plainHttpRemote('http://127.4.5.6')).toBe(false);
    expect(plainHttpRemote('http://localhost:3000')).toBe(false);
    expect(plainHttpRemote('http://[::1]:3000')).toBe(false);
    expect(plainHttpRemote('not a url')).toBe(false);
  });
});
