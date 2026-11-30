import { afterEach, describe, expect, it, vi } from 'vitest';
import { mcpBoundary, mcpMetadata } from './mcp-oauth';

vi.mock('#platform', () => ({
  env: {
    get APP_URL() {
      return process.env.STORYPANE_APP_URL;
    },
  },
}));

afterEach(() => vi.unstubAllEnvs());

describe('MCP HTTP boundary', () => {
  it('allows originless clients and validates any supplied Origin', () => {
    vi.stubEnv('STORYPANE_APP_URL', 'https://cms.test');
    const url = 'https://cms.test/mcp';
    expect(mcpBoundary(new Request(url))).toBe('https://cms.test');
    expect(mcpBoundary(new Request(url, { headers: { origin: 'https://cms.test' } }))).toBe(
      'https://cms.test',
    );
    for (const origin of [
      'null',
      'https://evil.test',
      'https://cms.test:1234',
      'https://cms.test https://evil.test',
    ]) {
      expect(() => mcpBoundary(new Request(url, { headers: { origin } }))).toThrow(
        'Invalid request origin',
      );
    }
    expect(() => mcpBoundary(new Request('http://cms.test/mcp'))).toThrow('HTTPS');
    expect(() => mcpBoundary(new Request('https://wrong-host.test/mcp'))).toThrow('HTTPS');
    expect(() =>
      mcpBoundary(
        new Request('http://cms.test/mcp', {
          headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'cms.test' },
        }),
      ),
    ).toThrow('HTTPS');
  });

  it('allows HTTP on loopback and advertises HTTPS-bound metadata elsewhere', async () => {
    vi.stubEnv('STORYPANE_APP_URL', 'http://127.0.0.1:3130');
    expect(mcpBoundary(new Request('http://127.0.0.1:3130/mcp'))).toBe('http://127.0.0.1:3130');
    vi.stubEnv('STORYPANE_APP_URL', 'https://cms.test');
    const request = new Request('https://cms.test/.well-known/oauth-protected-resource/mcp');
    expect(await mcpMetadata(request, 'resource').json()).toMatchObject({
      resource: 'https://cms.test/mcp',
      authorization_servers: ['https://cms.test'],
      bearer_methods_supported: ['header'],
    });
    expect(await mcpMetadata(request, 'authorization').json()).toMatchObject({
      issuer: 'https://cms.test',
      code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
    });
  });
});
