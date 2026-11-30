import { z } from 'zod';

export const managementScopes = [
  'read',
  'content:edit',
  'content:publish',
  'assets:write',
  'schemas:write',
  'datasources:write',
  'settings:write',
  'admin',
] as const;
export type ManagementScope = (typeof managementScopes)[number];

export const managementTokenInputSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    scopes: z
      .array(z.enum(managementScopes))
      .min(1)
      .max(managementScopes.length)
      .refine((items) => items.includes('read'), 'Read access is required')
      .refine((items) => new Set(items).size === items.length, 'Duplicate permission'),
  })
  .strict();

export const mcpScopeLabels = {
  read: 'Read content and configuration',
  'content:edit': 'Create, edit and delete content',
  'content:publish': 'Publish and unpublish content',
  'assets:write': 'Upload, change and delete assets',
  'schemas:write': 'Change schemas and stage migrations',
  'datasources:write': 'Change and delete datasources',
  'settings:write': 'Change space settings',
  admin: 'Administer this space, including members and credentials',
} satisfies Record<ManagementScope, string>;

export type McpConnection = {
  id: string;
  clientName: string;
  userName: string;
  scopes: ManagementScope[];
  createdAt: string;
  lastUsedAt: string | null;
};
