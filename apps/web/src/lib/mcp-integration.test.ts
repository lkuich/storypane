import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { StorypaneError, type Actor, type ManagementScope } from '@storypane/core';
import { StorypaneStore } from '@storypane/db';
import { migrate } from '@storypane/db/migrate';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { GET as cms } from '../app/api/cms/[...path]/route';
import { POST as mcp } from '../app/mcp/route';
import { authorizeMcp, consentMcp, registerMcp, tokenMcp } from './mcp-oauth';

const mocks = vi.hoisted(() => ({ installation: {} }));
vi.mock('@storypane/db/installation', () => ({ getInstallation: () => mocks.installation }));
vi.mock('#platform', () => ({
  env: {
    APP_URL: 'https://cms.test',
    ROOMS: { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) },
  },
}));

const connectionString =
  process.env.TEST_DATABASE_URL ??
  'postgresql://storypane:storypane@127.0.0.1:55432/storypane_test';
const database = new URL(connectionString);
if (
  !['localhost', '127.0.0.1'].includes(database.hostname) ||
  database.pathname !== `/${process.env.POSTGRES_DB ?? 'storypane'}_test`
)
  throw new Error('MCP integration tests require the dedicated local test database');
const schema = `mcp_test_${randomUUID().replaceAll('-', '')}`;
const admin = new Pool({ connectionString });
const pool = new Pool({ connectionString, options: `-c search_path=${schema},public` });
const base = 'https://cms.test';
const resource = `${base}/mcp`;
const callback = 'https://oauth-client.test/callback';
const verifier = 'a'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const auth = { userId: 'mcp-user', sessionId: 'mcp-test-session' };
let actor: Actor;
let otherActor: Actor;
let store: StorypaneStore;
let otherStore: StorypaneStore;
let clientId: string;
const rateLimit = vi.fn(async () => true);

beforeAll(async () => {
  vi.stubEnv('STORYPANE_MCP_REDIRECT_URIS', callback);
  await admin.query(`CREATE SCHEMA ${schema}`);
  await pool.query(
    'CREATE TABLE "user" (id text PRIMARY KEY, name text NOT NULL, email text NOT NULL)',
  );
  await pool.query(
    "INSERT INTO \"user\" VALUES('mcp-user','Member','member@mcp.test'),('mcp-admin','Admin','admin@mcp.test')",
  );
  await migrate(pool);
  await pool.query(
    await readFile(
      new URL(
        '../../../../packages/db/installation-migrations/004_mcp_clients.sql',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const assertSession = async (user: typeof auth) => {
    if (![auth.userId, 'mcp-admin'].includes(user.userId) || user.sessionId !== auth.sessionId)
      throw new StorypaneError('unauthenticated', 'Fixture session required');
  };
  const accountStore = new StorypaneStore(pool, { authorizeSession: assertSession });
  const one = await accountStore.createSpace(auth, { name: 'Space A' });
  const two = await accountStore.createSpace(auth, { name: 'Space B' });
  actor = { ...auth, spaceId: one.id, role: 'admin' };
  otherActor = { ...auth, spaceId: two.id, role: 'admin' };
  await pool.query(
    "INSERT INTO memberships(space_id,user_id,role) VALUES($1,'mcp-admin','admin')",
    [one.id],
  );
  store = new StorypaneStore(pool, { spaceId: one.id, authorizeSession: assertSession });
  otherStore = new StorypaneStore(pool, { spaceId: two.id, authorizeSession: assertSession });
  const stores = new Map([
    [one.id, store],
    [two.id, otherStore],
  ]);
  Object.assign(mocks.installation, {
    pool,
    authentication: () => ({
      getSession: async (request: Request) => {
        const userId = request.headers.get('cookie')?.replace('fixture=', '');
        return userId ? { user: { id: userId }, session: { id: auth.sessionId } } : null;
      },
    }),
    acquire: async (id: string) => {
      const selected = stores.get(id);
      if (!selected) throw new StorypaneError('not_found', 'Space not found');
      return { store: selected, db: pool, close: async () => undefined };
    },
    forEachSpace: async (work: (id: string) => Promise<void>) => {
      for (const id of stores.keys()) await work(id);
    },
    assertProvider: async () => undefined,
    assertSession,
    syncProfile: async () => undefined,
    allowMcpRequest: rateLimit,
  });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

function json(path: string, body: unknown, userId = auth.userId) {
  return new Request(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, Cookie: `fixture=${userId}` },
    body: JSON.stringify(body),
  });
}

function registration(uri: string) {
  return registerMcp(
    json('/oauth/mcp/register', {
      redirect_uris: [uri],
      client_name: 'Fixture client',
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  );
}

function authorizeQuery(uri = callback) {
  return new URLSearchParams({
    client_id: clientId,
    redirect_uri: uri,
    resource,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'fixture-state',
  }).toString();
}

async function consent(scopes: ManagementScope[]) {
  const result = await consentMcp(
    json('/oauth/mcp/consent', {
      query: authorizeQuery(),
      action: 'allow',
      spaceId: actor.spaceId,
      scopes,
    }),
  );
  expect(result.status).toBe(200);
  const redirect = new URL((await result.json()).redirect);
  expect(redirect.origin).toBe(new URL(callback).origin);
  expect(redirect.searchParams.get('state')).toBe('fixture-state');
  return redirect.searchParams.get('code')!;
}

function token(fields: Record<string, string>) {
  return tokenMcp(
    new Request(base + '/oauth/mcp/token', {
      method: 'POST',
      body: new URLSearchParams({ client_id: clientId, resource, ...fields }),
    }),
  );
}

const redeem = (code: string, codeVerifier = verifier, audience = resource) =>
  token({
    grant_type: 'authorization_code',
    code,
    code_verifier: codeVerifier,
    redirect_uri: callback,
    resource: audience,
  });

const refresh = (refreshToken: string) =>
  token({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });

function rpc(token?: string, method = 'tools/list', params?: unknown, headers?: HeadersInit) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set('Content-Type', 'application/json');
  requestHeaders.set('Accept', 'application/json, text/event-stream');
  requestHeaders.set('MCP-Protocol-Version', '2025-11-25');
  if (token) requestHeaders.set('Authorization', `Bearer ${token}`);
  return mcp(
    new Request(resource, {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
}

async function tool(token: string, name: string, args: unknown) {
  const response = await rpc(token, 'tools/call', { name, arguments: args });
  expect(response.status).toBe(200);
  const { result } = await response.json();
  return { isError: result.isError ?? false, data: JSON.parse(result.content[0].text) };
}

const write = { path: '/folders', method: 'POST', body: { name: 'Fixture', slug: 'fixture' } };

it('registers, authorizes with PKCE, uses the CMS as the issuer, and enforces space, scopes and revocation', async () => {
  expect(await (await registration('https://wrong.test/callback')).json()).toEqual({
    error: 'invalid_redirect_uri',
  });
  const registered = await registration(callback);
  expect(registered.status).toBe(201);
  clientId = (await registered.json()).client_id;
  const authResponse = await authorizeMcp(
    new Request(base + '/oauth/mcp/authorize?' + authorizeQuery()),
  );
  expect(authResponse.status).toBe(303);
  expect(new URL(authResponse.headers.get('Location')!).origin).toBe(base);
  const badRedirect = await authorizeMcp(
    new Request(base + '/oauth/mcp/authorize?' + authorizeQuery('https://wrong.test/callback')),
  );
  expect(badRedirect.status).toBe(400);
  expect(badRedirect.headers.has('Location')).toBe(false);

  const consentRequest = { query: authorizeQuery(), action: 'view' };
  const anonymous = new Request(json('/oauth/mcp/consent', consentRequest), {
    headers: { 'Content-Type': 'application/json', Origin: base },
  });
  expect((await consentMcp(anonymous)).status).toBe(401);
  const view = await consentMcp(json('/oauth/mcp/consent', consentRequest));
  expect((await view.json()).spaces.map((space: { id: string }) => space.id)).toEqual([
    actor.spaceId,
    otherActor.spaceId,
  ]);

  const code = await consent(['read']);
  expect(await (await redeem(code, 'b'.repeat(43))).json()).toEqual({ error: 'invalid_grant' });
  // The requested resource is validated before consuming the code.
  const wrongTarget = await redeem(code, verifier, base + '/different');
  expect(await wrongTarget.json()).toEqual({ error: 'invalid_target' });
  const response = await redeem(code);
  expect(response.status, await response.clone().text()).toBe(200);
  const read = await response.json();
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(read).toMatchObject({ scope: 'read', token_type: 'Bearer', expires_in: 900 });
  expect(await (await redeem(code)).json()).toEqual({ error: 'invalid_grant' });

  const unauthenticated = await rpc(undefined, 'tools/list', undefined, {
    Cookie: `fixture=${auth.userId}`,
  });
  expect(unauthenticated.status).toBe(401);
  expect(unauthenticated.headers.get('WWW-Authenticate')).toContain(
    base + '/.well-known/oauth-protected-resource/mcp',
  );
  expect(
    (await rpc(read.access_token, 'tools/list', undefined, { Origin: 'https://wrong.test' }))
      .status,
  ).toBe(403);
  expect((await rpc(read.access_token)).status).toBe(200);
  expect(rateLimit).toHaveBeenCalledWith('user:mcp-user', 120);
  rateLimit.mockResolvedValueOnce(false);
  expect((await rpc(read.access_token)).status).toBe(429);

  expect(await tool(read.access_token, 'storypane_read', { path: '/folders' })).toMatchObject({
    isError: false,
  });
  expect(await tool(read.access_token, 'storypane_write', write)).toMatchObject({
    isError: true,
    data: { code: 'forbidden', status: 403 },
  });
  expect(
    await tool(read.access_token, 'storypane_read', {
      path: `/../../spaces/${otherActor.spaceId}/folders`,
    }),
  ).toMatchObject({ isError: true });
  const wrongSpace = read.access_token.replace(actor.spaceId, otherActor.spaceId);
  expect((await rpc(wrongSpace)).status).toBe(401);

  expect(
    await (
      await token({
        grant_type: 'refresh_token',
        refresh_token: read.refresh_token,
        scope: 'read admin',
      })
    ).json(),
  ).toEqual({ error: 'invalid_scope' });
  const next = await (
    await token({
      grant_type: 'refresh_token',
      refresh_token: read.refresh_token,
      scope: 'read',
    })
  ).json();
  expect(next.refresh_token).not.toBe(read.refresh_token);
  expect((await rpc(read.access_token)).status).toBe(401);
  expect((await rpc(next.access_token)).status).toBe(200);
  expect(await (await refresh(read.refresh_token)).json()).toEqual({ error: 'invalid_grant' });
  expect((await rpc(next.access_token)).status).toBe(401);

  const writer = await (await redeem(await consent(['read', 'content:edit']))).json();
  expect(await tool(writer.access_token, 'storypane_write', write)).toMatchObject({
    isError: false,
  });
  await store.seed(actor);
  const [story] = await store.listStories(actor);
  const [locale] = await store.listLocales(actor, story.id);
  const snapshot = await store.getSnapshot(actor, story.id, locale.id);
  const block = snapshot.blocks.find((item) => typeof item.fields.title === 'string')!;
  const lease = await store.acquireLease(actor, story.id, locale.id, block.id);
  const command = {
    path: `/stories/${story.id}/locales/${locale.id}/commands`,
    method: 'POST',
    body: {
      type: 'saveBlock',
      mutationId: randomUUID(),
      expectedRevisions: { [block.id]: block.revision },
      payload: { blockId: block.id, fields: block.fields },
    },
  };
  expect(
    await tool(writer.access_token, 'storypane_read', {
      path: `/stories/${story.id}/locales/${locale.id}`,
    }),
  ).toMatchObject({
    isError: false,
    data: { leases: [expect.not.objectContaining({ token: lease.token })] },
  });
  expect(await tool(writer.access_token, 'storypane_write', command)).toMatchObject({
    isError: true,
    data: { code: 'locked', status: 423 },
  });
  await store.releaseLease(actor, story.id, locale.id, block.id, lease.token!);
  expect(
    await tool(writer.access_token, 'storypane_write', {
      ...command,
      body: { ...command.body, expectedRevisions: { [block.id]: -1 } },
    }),
  ).toMatchObject({ isError: true, data: { code: 'invalid', status: 400 } });
  expect(
    await tool(writer.access_token, 'storypane_write', {
      ...command,
      body: { ...command.body, expectedRevisions: { [block.id]: block.revision + 1 } },
    }),
  ).toMatchObject({ isError: true, data: { code: 'stale_revision', status: 409 } });
  await pool.query("UPDATE memberships SET role='viewer' WHERE space_id=$1 AND user_id=$2", [
    actor.spaceId,
    actor.userId,
  ]);
  expect(
    await tool(writer.access_token, 'storypane_write', {
      ...write,
      body: { name: 'No longer allowed', slug: 'denied' },
    }),
  ).toMatchObject({ isError: true, data: { code: 'forbidden', status: 403 } });
  const list = await cms(
    new Request(base + '/api/cms/mcp-connections', {
      headers: { Cookie: `fixture=${auth.userId}`, 'x-storypane-space-id': actor.spaceId },
    }),
    { params: Promise.resolve({ path: ['mcp-connections'] }) },
  );
  const connections = await list.json();
  expect(connections).toEqual([
    expect.objectContaining({
      clientName: 'Fixture client',
      userName: 'Member',
      scopes: ['read', 'content:edit'],
      lastUsedAt: expect.any(String),
      createdAt: expect.any(String),
    }),
  ]);
  const id = connections[0].id;
  await expect(otherStore.revokeMcp(otherActor, id)).rejects.toMatchObject({ code: 'not_found' });
  const revoke = await cms(
    new Request(base + '/api/cms/mcp-connections/' + id, {
      method: 'DELETE',
      headers: { Cookie: 'fixture=mcp-admin', Origin: base, 'x-storypane-space-id': actor.spaceId },
    }),
    { params: Promise.resolve({ path: ['mcp-connections', id] }) },
  );
  expect(revoke.status).toBe(200);
  expect((await rpc(writer.access_token)).status).toBe(401);
  expect(await (await refresh(writer.refresh_token)).json()).toEqual({ error: 'invalid_grant' });
  expect(
    (await pool.query('SELECT event FROM mcp_audit ORDER BY created_at, id')).rows.map(
      (row) => row.event,
    ),
  ).toEqual([
    'grant',
    'refresh',
    'revoke',
    'grant',
    'write',
    'write',
    'write',
    'write',
    'write',
    'revoke',
  ]);
});
