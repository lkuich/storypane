import { env } from '#platform';
import { managementScopes, StorypaneError, type ManagementScope } from '@storypane/core';
import { mcpCredential } from '@storypane/db';
import { authenticate, authenticateSession, createServices } from './context';
import { assertOrigin, errorResponse, jsonResponse, readJson } from './http';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const localhost = ['localhost', '127.0.0.1', '[::1]'];
const oauthHeaders = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

function hasControlCharacters(value: string) {
  return [...value].some((character) => character < ' ' || character === '\x7f');
}

function safeURL(value: string) {
  if (/[\s\\]/.test(value) || hasControlCharacters(value)) return null;
  try {
    const url = new URL(value);
    return !url.username &&
      !url.password &&
      !value.includes('#') &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && localhost.includes(url.hostname)))
      ? url
      : null;
  } catch {
    return null;
  }
}

export function mcpBoundary(request: Request) {
  const app = safeURL(env.APP_URL);
  if (!app || new URL(request.url).origin !== app.origin)
    throw new StorypaneError('forbidden', 'Use the configured HTTPS CMS origin');
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== app.origin)
    throw new StorypaneError('forbidden', 'Invalid request origin');
  return app.origin;
}

export function mcpMetadata(request: Request, type: 'resource' | 'authorization') {
  try {
    const origin = mcpBoundary(request);
    return jsonResponse(
      type === 'resource'
        ? {
            resource: `${origin}/mcp`,
            authorization_servers: [origin],
            bearer_methods_supported: ['header'],
            scopes_supported: ['read'],
          }
        : {
            issuer: origin,
            authorization_endpoint: `${origin}/oauth/mcp/authorize`,
            token_endpoint: `${origin}/oauth/mcp/token`,
            registration_endpoint: `${origin}/oauth/mcp/register`,
            response_types_supported: ['code'],
            response_modes_supported: ['query'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256'],
            scopes_supported: managementScopes,
          },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

function redirectAllowed(uri: string, allowlist = process.env.STORYPANE_MCP_REDIRECT_URIS ?? '') {
  return (
    uri.length <= 2048 &&
    Boolean(safeURL(uri)) &&
    allowlist
      .split(',')
      .map((entry) => entry.trim())
      .includes(uri)
  );
}

function oauthError(error: string, status = 400) {
  return Response.json({ error }, { status, headers: oauthHeaders });
}

export async function registerMcp(request: Request) {
  try {
    mcpBoundary(request);
    const input = (await readJson(request)) as {
      client_name?: unknown;
      redirect_uris?: unknown;
      token_endpoint_auth_method?: unknown;
      grant_types?: unknown;
      response_types?: unknown;
    } | null;
    if (!input || typeof input !== 'object' || Array.isArray(input))
      return oauthError('invalid_client_metadata');
    if (
      !Array.isArray(input.redirect_uris) ||
      !input.redirect_uris.length ||
      input.redirect_uris.length > 10 ||
      !input.redirect_uris.every((uri) => typeof uri === 'string' && redirectAllowed(uri))
    )
      return oauthError('invalid_redirect_uri');
    if (
      (input.token_endpoint_auth_method !== undefined &&
        input.token_endpoint_auth_method !== 'none') ||
      (input.grant_types !== undefined &&
        (!Array.isArray(input.grant_types) ||
          !input.grant_types.includes('authorization_code') ||
          input.grant_types.some(
            (type) => !['authorization_code', 'refresh_token'].includes(type),
          ))) ||
      (input.response_types !== undefined &&
        (!Array.isArray(input.response_types) ||
          input.response_types.length !== 1 ||
          input.response_types[0] !== 'code'))
    )
      return oauthError('invalid_client_metadata');
    const name = input.client_name === undefined ? 'MCP client' : input.client_name;
    if (typeof name !== 'string' || !name.trim() || name.length > 80 || hasControlCharacters(name))
      return oauthError('invalid_client_metadata');
    const redirectUris = [...new Set<string>(input.redirect_uris)].sort();
    const { installation } = createServices();
    if (!(await installation.allowMcpRequest('registration', 60)))
      return new Response(null, { status: 429, headers: { ...oauthHeaders, 'Retry-After': '60' } });
    const {
      rows: [client],
    } = await installation.pool.query(
      `INSERT INTO mcp_clients(name,redirect_uris) VALUES($1,$2)
       ON CONFLICT (name,redirect_uris) DO UPDATE SET name=EXCLUDED.name RETURNING id`,
      [name.trim(), redirectUris],
    );
    return jsonResponse(
      {
        client_id: client.id,
        client_name: name.trim(),
        redirect_uris: redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      },
      201,
    );
  } catch (error) {
    return error instanceof StorypaneError && error.code === 'invalid'
      ? oauthError('invalid_client_metadata')
      : errorResponse(error);
  }
}

type Services = ReturnType<typeof createServices>;

function unique(params: URLSearchParams, key: string) {
  const values = params.getAll(key);
  if (values.length > 1) throw new StorypaneError('invalid', 'Duplicate OAuth parameter');
  return values[0] ?? '';
}

async function authorization(raw: string, origin: string, services: Services) {
  if (raw.length > 8192) throw new StorypaneError('invalid', 'Invalid authorization request');
  const params = new URLSearchParams(raw);
  const clientId = unique(params, 'client_id');
  const redirectUri = unique(params, 'redirect_uri');
  const state = unique(params, 'state');
  const resource = `${origin}/mcp`;
  const challenge = unique(params, 'code_challenge');
  if (!uuid.test(clientId) || !redirectAllowed(redirectUri))
    throw new StorypaneError('invalid', 'Client or redirect URI is unavailable');
  const {
    rows: [client],
  } = await services.installation.pool.query(
    'SELECT name FROM mcp_clients WHERE id=$1 AND $2=ANY(redirect_uris)',
    [clientId, redirectUri],
  );
  if (!client) throw new StorypaneError('invalid', 'Client or redirect URI is unavailable');
  if (
    unique(params, 'response_type') !== 'code' ||
    unique(params, 'code_challenge_method') !== 'S256' ||
    !/^[\w-]{43}$/.test(challenge) ||
    state.length > 2048 ||
    (params.has('response_mode') && unique(params, 'response_mode') !== 'query')
  )
    throw new StorypaneError('invalid', 'Authorization code with S256 PKCE is required');
  if (params.has('resource') && unique(params, 'resource') !== resource)
    throw new StorypaneError('invalid', 'Invalid resource');
  return { clientId, clientName: client.name as string, redirectUri, state, resource, challenge };
}

export async function authorizeMcp(request: Request) {
  try {
    const origin = mcpBoundary(request);
    const query = new URL(request.url).search;
    await authorization(query, origin, createServices());
    const target = new URL('/', origin);
    target.searchParams.set('mcp_authorize', query);
    return new Response(null, { status: 303, headers: { ...oauthHeaders, Location: target.href } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function consentMcp(request: Request) {
  const services = createServices();
  try {
    const origin = mcpBoundary(request);
    assertOrigin(request, origin);
    const input = (await readJson(request)) as {
      query?: unknown;
      action?: unknown;
      spaceId?: unknown;
      scopes?: unknown;
    } | null;
    if (!input || typeof input.query !== 'string')
      throw new StorypaneError('invalid', 'Invalid consent request');
    const consent = await authorization(input.query, origin, services);
    const session = await authenticateSession(request, services);
    if (input.action === 'view') {
      const spaces: Array<{ id: string; name: string; scopes: ManagementScope[] }> = [];
      await services.installation.forEachSpace(async (id) => {
        const selected = await services.installation.acquire(id, services.authentication);
        try {
          const memberships = await selected.store.listSpaces({
            userId: session.user.id,
            sessionId: session.session.id,
          });
          const space = memberships.find((entry) => entry.id === id);
          if (space?.permissions.includes('content:read'))
            spaces.push({
              id: space.id,
              name: space.name,
              scopes: managementScopes.filter((scope) =>
                scope === 'admin'
                  ? space.role === 'admin'
                  : space.permissions.some(
                      (permission) => permission === (scope === 'read' ? 'content:read' : scope),
                    ),
              ),
            });
        } finally {
          await selected.close();
        }
      });
      return jsonResponse({
        clientName: consent.clientName,
        redirectUri: consent.redirectUri,
        spaces,
      });
    }
    const target = new URL(consent.redirectUri);
    if (consent.state) target.searchParams.set('state', consent.state);
    if (input.action === 'deny') {
      target.searchParams.set('error', 'access_denied');
    } else {
      if (
        input.action !== 'allow' ||
        typeof input.spaceId !== 'string' ||
        !uuid.test(input.spaceId) ||
        !Array.isArray(input.scopes)
      )
        throw new StorypaneError('invalid', 'Select a space and permissions');
      const headers = new Headers(request.headers);
      headers.set('x-storypane-space-id', input.spaceId);
      const { actor } = await authenticate(new Request(request.url, { headers }), services);
      target.searchParams.set(
        'code',
        await services.store.grantMcp(actor, { ...consent, scopes: input.scopes }),
      );
    }
    return jsonResponse({ redirect: target.href });
  } catch (error) {
    return errorResponse(error);
  } finally {
    await services.close();
  }
}

async function tokenForm(request: Request) {
  if (
    !/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(
      request.headers.get('content-type') ?? '',
    ) ||
    !request.body
  )
    throw new StorypaneError('invalid', 'Expected an OAuth token form');
  const reader = request.body.pipeThrough(new TextDecoderStream()).getReader();
  let body = '';
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, 30_000);
  try {
    for (;;) {
      const chunk = await reader.read();
      if (timedOut) throw new StorypaneError('invalid', 'OAuth token form timed out');
      if (chunk.done) return new URLSearchParams(body);
      body += chunk.value;
      if (body.length > 8192) {
        void reader.cancel().catch(() => {});
        throw new StorypaneError('invalid', 'OAuth token form is too large');
      }
    }
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }
}

function lifetime(value: string | undefined, fallback: number, max: number) {
  if (value === undefined) return fallback;
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > max)
    throw new StorypaneError('unavailable', 'Invalid MCP token lifetime configuration');
  return seconds;
}

export async function tokenMcp(request: Request) {
  const services = createServices();
  try {
    const resource = `${mcpBoundary(request)}/mcp`;
    const params = await tokenForm(request);
    if (params.has('resource') && unique(params, 'resource') !== resource)
      return oauthError('invalid_target');
    if (request.headers.has('authorization') || params.has('client_secret'))
      return oauthError('invalid_client');
    const clientId = unique(params, 'client_id');
    if (!uuid.test(clientId)) return oauthError('invalid_client');
    const grantType = unique(params, 'grant_type');
    if (grantType !== 'authorization_code' && grantType !== 'refresh_token')
      return oauthError('unsupported_grant_type');
    const isCode = grantType === 'authorization_code';
    const credential = mcpCredential(
      unique(params, isCode ? 'code' : 'refresh_token'),
      isCode ? 'code' : 'refresh',
    );
    if (!credential) return oauthError('invalid_grant');
    const code = isCode
      ? { verifier: unique(params, 'code_verifier'), redirectUri: unique(params, 'redirect_uri') }
      : undefined;
    if (
      code &&
      (!/^[A-Za-z0-9._~-]{43,128}$/.test(code.verifier) || !redirectAllowed(code.redirectUri))
    )
      return oauthError('invalid_grant');
    const scope = !isCode && params.has('scope') ? unique(params, 'scope') : undefined;
    const scopes = scope?.split(' ');
    if (
      scopes &&
      (!scopes.includes('read') ||
        new Set(scopes).size !== scopes.length ||
        !scopes.every((item) => managementScopes.some((supported) => supported === item)))
    ) {
      return oauthError('invalid_scope');
    }
    const accessSeconds = lifetime(process.env.STORYPANE_MCP_ACCESS_TOKEN_SECONDS, 900, 3600);
    const refreshSeconds = lifetime(
      process.env.STORYPANE_MCP_REFRESH_TOKEN_SECONDS,
      2592000,
      7776000,
    );
    await services.selectSpace(credential.spaceId);
    const tokens = await services.store.exchangeMcp({
      credential,
      clientId,
      resource,
      accessSeconds,
      refreshSeconds,
      code,
      scopes,
    });
    if (tokens === 'invalid_scope') return oauthError('invalid_scope');
    if (!tokens) return oauthError('invalid_grant');
    return Response.json(
      {
        access_token: tokens.accessToken,
        token_type: 'Bearer',
        expires_in: accessSeconds,
        refresh_token: tokens.refreshToken,
        scope: tokens.scopes.join(' '),
      },
      { headers: { ...oauthHeaders, Pragma: 'no-cache' } },
    );
  } catch (error) {
    if (error instanceof StorypaneError) {
      if (error.code === 'invalid') return oauthError('invalid_request');
      if (['unauthenticated', 'not_found'].includes(error.code)) return oauthError('invalid_grant');
    }
    return errorResponse(error);
  } finally {
    await services.close();
  }
}
