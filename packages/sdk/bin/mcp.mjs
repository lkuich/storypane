import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { readFile } from 'node:fs/promises';
import { createManagementClient } from '../dist/management.js';
import { createStorypaneMcp } from '../dist/mcp.js';

export async function runMcp(setting) {
  const api = createManagementClient({
    url: setting('URL'),
    spaceId: setting('SPACE_ID'),
    token: setting('MANAGEMENT_TOKEN'),
  });
  const { version } = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  );
  const server = createStorypaneMcp(version, api);
  await server.connect(new StdioServerTransport());
}
