import { mcpMetadata } from '../../../../../lib/mcp-oauth';

export const GET = (request: Request) => mcpMetadata(request, 'authorization');
