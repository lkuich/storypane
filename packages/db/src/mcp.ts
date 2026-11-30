import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Actor, ManagementScope } from '@storypane/core';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function mcpSecret(kind: 'code' | 'access' | 'refresh', spaceId: string) {
  return `sp_${kind}_${spaceId}_${randomBytes(32).toString('base64url')}`;
}

export function mcpCredential(value: string, kind: 'code' | 'access' | 'refresh') {
  const match =
    /^sp_(code|access|refresh)_([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})_[\w-]{43}$/.exec(
      value,
    );
  return match?.[1] === kind ? { spaceId: match[2], hash: hash(value) } : null;
}

export type McpConsent = {
  clientId: string;
  clientName: string;
  redirectUri: string;
  resource: string;
  challenge: string;
  scopes: ManagementScope[];
};

export type McpExchange = {
  credential: { spaceId: string; hash: string };
  clientId: string;
  resource: string;
  accessSeconds: number;
  refreshSeconds: number;
  scopes?: string[];
  code?: { verifier: string; redirectUri: string };
};

export async function auditMcp(
  client: PoolClient,
  actor: Pick<Actor, 'spaceId' | 'userId'>,
  grantId: string,
  event: 'grant' | 'refresh' | 'revoke' | 'write',
  write?: { method: string; resource: string },
) {
  await client.query(
    'INSERT INTO mcp_audit(space_id,grant_id,user_id,event,method,resource) VALUES($1,$2,$3,$4,$5,$6)',
    [actor.spaceId, grantId, actor.userId, event, write?.method ?? null, write?.resource ?? null],
  );
}

export async function exchangeMcp(
  client: PoolClient,
  input: McpExchange,
  assertIdentity: (userId: string) => Promise<void>,
) {
  const { clientId, resource, code, credential } = input;
  const { spaceId } = credential;
  const grant = (
    await client.query(
      `SELECT g.*,code_expires_at>clock_timestamp() AS code_valid,
        refresh_expires_at>clock_timestamp() AS refresh_valid
      FROM mcp_grants g JOIN memberships m ON m.space_id=g.space_id AND m.user_id=g.user_id
      WHERE g.space_id=$1 AND g.client_id=$2 AND g.resource=$3 AND g.revoked_at IS NULL AND
      ${code ? 'g.code_hash=$4' : 'g.id=(SELECT grant_id FROM mcp_refresh_tokens WHERE token_hash=$4)'}
      FOR UPDATE OF g`,
      [spaceId, clientId, resource, credential.hash],
    )
  ).rows[0];
  if (!grant) return null;
  if (
    code &&
    (!grant.code_valid ||
      code.redirectUri !== grant.redirect_uri ||
      createHash('sha256').update(code.verifier).digest('base64url') !== grant.challenge)
  )
    return null;
  if (!code && !grant.refresh_valid) return null;
  await assertIdentity(grant.user_id);
  const actor = { spaceId, userId: grant.user_id };
  if (!code) {
    const {
      rows: [refresh],
    } = await client.query('SELECT used_at FROM mcp_refresh_tokens WHERE token_hash=$1', [
      credential.hash,
    ]);
    if (refresh.used_at) {
      await client.query('UPDATE mcp_grants SET revoked_at=clock_timestamp() WHERE id=$1', [
        grant.id,
      ]);
      await auditMcp(client, actor, grant.id, 'revoke');
      return null;
    }
  }

  const grantedScopes = grant.scopes as ManagementScope[];
  const scopes = (input.scopes ?? grantedScopes) as ManagementScope[];
  if (!scopes.every((scope) => grantedScopes.includes(scope))) return 'invalid_scope' as const;
  if (!code)
    await client.query(
      'UPDATE mcp_refresh_tokens SET used_at=clock_timestamp() WHERE token_hash=$1',
      [credential.hash],
    );
  const accessToken = mcpSecret('access', spaceId);
  const refreshToken = mcpSecret('refresh', spaceId);
  await client.query(
    `UPDATE mcp_grants SET code_hash=NULL,access_hash=$2,
     access_expires_at=clock_timestamp()+($3 * interval '1 second'),
     refresh_expires_at=COALESCE(refresh_expires_at,clock_timestamp()+($4 * interval '1 second')),scopes=$5
     WHERE id=$1`,
    [grant.id, hash(accessToken), input.accessSeconds, input.refreshSeconds, scopes],
  );
  await client.query('INSERT INTO mcp_refresh_tokens(token_hash,grant_id) VALUES($1,$2)', [
    hash(refreshToken),
    grant.id,
  ]);
  if (!code) await auditMcp(client, actor, grant.id, 'refresh');
  return { accessToken, refreshToken, scopes };
}
