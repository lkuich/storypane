'use client';

import { useCallback, useEffect, useState } from 'react';
import { mcpScopeLabels, type McpConnection } from '@storypane/core';
import { Button, ErrorNotice, Loading } from '@storypane/ui';
import { api, errorMessage } from '../editor/api';

export function McpConnections({ spaceId }: { spaceId: string }) {
  const [connections, setConnections] = useState<McpConnection[] | null>(null);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setError('');
    try {
      setConnections(
        await api<McpConnection[]>('/mcp-connections', {
          headers: { 'x-storypane-space-id': spaceId },
        }),
      );
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [spaceId]);
  useEffect(() => {
    void load();
  }, [load]);

  async function revoke(id: string) {
    setError('');
    setBusy(id);
    try {
      await api(`/mcp-connections/${id}`, {
        method: 'DELETE',
        headers: { 'x-storypane-space-id': spaceId },
      });
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <section className="panel management-settings">
      <header className="panel-heading">
        <h2>MCP connections</h2>
      </header>
      <div className="panel-body">
        <ErrorNotice message={error} retry={!connections ? load : undefined} />
        {!connections && !error && <Loading label="Loading MCP connections…" />}
        {connections?.length === 0 && <p>No connected MCP clients.</p>}
        {connections && connections.length > 0 && (
          <ul className="management-token-list">
            {connections.map((connection) => (
              <li key={connection.id}>
                <div>
                  <strong>{connection.clientName}</strong>
                  <p>{connection.userName}</p>
                  <p>{connection.scopes.map((scope) => mcpScopeLabels[scope]).join(', ')}</p>
                  <small>
                    Created {new Date(connection.createdAt).toLocaleString()} · Last used{' '}
                    {connection.lastUsedAt
                      ? new Date(connection.lastUsedAt).toLocaleString()
                      : 'never'}
                  </small>
                </div>
                <Button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => void revoke(connection.id)}
                  aria-label={`Revoke ${connection.clientName} for ${connection.userName}`}
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
