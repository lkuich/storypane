import { StorypaneError } from '@storypane/core';
import { mcpCredential } from '@storypane/db';
import { createManagementClient } from '@storypane/sdk/management';
import { handleStorypaneMcp } from '@storypane/sdk/mcp';
import { version } from '../../../../../package.json';
import { createServices } from '../../lib/context';
import { errorResponse } from '../../lib/http';
import { mcpBoundary } from '../../lib/mcp-oauth';
import { managementRequest } from '../../lib/management-api';
import { dispatchCMS } from '../api/cms/[...path]/route';

async function handle(request: Request) {
  let origin: string;
  try {
    origin = mcpBoundary(request);
  } catch (error) {
    return errorResponse(error);
  }
  const challenge = (invalid: boolean) =>
    new Response(null, {
      status: 401,
      headers: {
        'Cache-Control': 'no-store',
        'WWW-Authenticate': `Bearer ${invalid ? 'error="invalid_token", ' : ''}resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="read"`,
      },
    });
  const bearer = request.headers.get('authorization');
  const credential = mcpCredential(bearer?.match(/^Bearer (\S+)$/i)?.[1] ?? '', 'access');
  if (!credential) return challenge(bearer !== null);

  const services = createServices();
  try {
    await services.selectSpace(credential.spaceId);
    const { actor, scopes } = await services.store.authenticateMcp(
      credential.hash,
      credential.spaceId,
      `${origin}/mcp`,
    );
    if (!(await services.installation.allowMcpRequest(`user:${actor.userId}`, 120)))
      return new Response(null, {
        status: 429,
        headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' },
      });
    await services.store.useMcp(actor);
    const api = createManagementClient({
      url: origin,
      spaceId: actor.spaceId,
      token: 'in-process',
      fetch: async (input, init) => {
        const target = new URL(String(input));
        const path = target.pathname.split('/').slice(4).map(decodeURIComponent);
        if (target.origin !== origin || path.some((part) => /[/\\]/.test(part)))
          return errorResponse(
            new StorypaneError('invalid', 'Use a space-relative management path, such as /stories'),
          );
        const forwarded = new Request(target, init);
        const response = await managementRequest(
          forwarded,
          path,
          (inner, route) =>
            dispatchCMS(inner, route, { actor, services, readOnly: scopes.length === 1 }),
          actor.spaceId,
        );
        if (response.status >= 300 && response.status < 400) throw new Error('Management redirect');
        return response;
      },
    });
    const headers = new Headers(request.headers);
    headers.delete('authorization');
    headers.delete('cookie');
    const init = {
      method: request.method,
      headers,
      body: request.body,
      signal: request.signal,
      duplex: 'half' as const,
    };
    const response = await handleStorypaneMcp(new Request(request.url, init), version, api);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } catch (error) {
    if (error instanceof StorypaneError && ['unauthenticated', 'not_found'].includes(error.code))
      return challenge(true);
    return errorResponse(error);
  } finally {
    await services.close();
  }
}

export { handle as GET, handle as POST, handle as DELETE };
