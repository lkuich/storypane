import { defineConfig } from 'vite';
import vinext from 'vinext';

export default defineConfig({
  root: new URL('./', import.meta.url).pathname,
  plugins: [
    {
      name: 'storypane-node-platform',
      apply: 'build',
      enforce: 'pre',
      resolveId(id) {
        if (id === '#platform') return { id: '@storypane/runtime-node', external: true };
        // Keep SQL paths and the shared resolver/error classes in their source packages.
        if (
          this.environment.name !== 'client' &&
          ['@storypane/db', '@storypane/core'].some(
            (name) => id === name || id.startsWith(`${name}/`),
          )
        )
          return { id, external: true };
      },
    },
    vinext({
      appDir: new URL('./src', import.meta.url).pathname,
      nextConfig: {
        output: 'standalone',
        headers: () => [
          {
            source: '/',
            has: [{ type: 'query', key: 'mcp_authorize' }],
            headers: [
              { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
              { key: 'Referrer-Policy', value: 'no-referrer' },
            ],
          },
        ],
        // The App Router scanner skips dot-prefixed directories.
        async rewrites() {
          return [
            {
              source: '/.well-known/oauth-authorization-server',
              destination: '/oauth/mcp/metadata/authorization',
            },
            {
              source: '/.well-known/oauth-protected-resource',
              destination: '/oauth/mcp/metadata/resource',
            },
            {
              source: '/.well-known/oauth-protected-resource/mcp',
              destination: '/oauth/mcp/metadata/resource',
            },
          ];
        },
      },
    }),
  ],
  environments: Object.fromEntries(
    ['rsc', 'ssr'].map((name) => [
      name,
      {
        resolve: {
          external: ['@storypane/runtime-node', '@storypane/db', '@storypane/core'],
        },
      },
    ]),
  ),
  ssr: { external: ['@storypane/runtime-node', '@storypane/db', '@storypane/core'] },
});
