'use client';

import { useEffect, useState } from 'react';
import { mcpScopeLabels, type ManagementScope } from '@storypane/core';
import { Button, ErrorNotice, Loading } from '@storypane/ui';
import { errorMessage, jsonRequest, requestJson } from '../features/editor/api';

type Consent = {
  clientName: string;
  redirectUri: string;
  spaces: Array<{ id: string; name: string; scopes: ManagementScope[] }>;
};

async function consentRequest<T>(getToken: () => Promise<string | null>, body: unknown) {
  const token = await getToken();
  return requestJson<T>('/oauth/mcp/consent', {
    ...jsonRequest('POST', body),
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function McpConsent({
  query,
  getToken,
  userEmail,
}: {
  query: string;
  userEmail: string;
  getToken: () => Promise<string | null>;
}) {
  const [consent, setConsent] = useState<Consent | null>(null);
  const [spaceId, setSpaceId] = useState('');
  const [scopes, setScopes] = useState<ManagementScope[]>(['read']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    void consentRequest<Consent>(getToken, { action: 'view', query }).then(
      (value) => {
        if (current) setConsent(value);
      },
      (cause: unknown) => {
        if (current) setError(errorMessage(cause));
      },
    );
    return () => {
      current = false;
    };
  }, [getToken, query]);

  async function respond(action: 'allow' | 'deny') {
    setBusy(true);
    setError('');
    try {
      const { redirect } = await consentRequest<{ redirect: string }>(getToken, {
        action,
        query,
        spaceId,
        scopes,
      });
      window.location.assign(redirect);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  }

  const space = consent?.spaces.find((item) => item.id === spaceId);
  return (
    <main className="login-form-wrap">
      <section className="panel login-card management-settings" aria-labelledby="mcp-consent-title">
        <header className="panel-heading">
          <h1 id="mcp-consent-title">Connect to Storypane</h1>
        </header>
        <div className="panel-body">
          <ErrorNotice message={error} />
          {!consent && !error && <Loading label="Loading connector details…" />}
          {consent && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void respond('allow');
              }}
            >
              <p>Signed in as {userEmail}</p>
              <p>
                <strong>{consent.clientName}</strong> requests access to a Storypane space. After
                approval you’ll return to <strong>{new URL(consent.redirectUri).origin}</strong>.
              </p>
              {consent.spaces.length === 0 ? (
                <p>You need read access to a space to connect.</p>
              ) : (
                <div className="field">
                  <label htmlFor="mcp-consent-space">Space</label>
                  <select
                    id="mcp-consent-space"
                    required
                    value={spaceId}
                    disabled={busy}
                    onChange={(event) => {
                      setSpaceId(event.target.value);
                      setScopes(['read']);
                    }}
                  >
                    <option value="">Choose a space</option>
                    {consent.spaces.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {space && (
                <fieldset className="management-scopes" disabled={busy}>
                  <legend>Permissions</legend>
                  <p>{mcpScopeLabels.read} (required)</p>
                  {space.scopes
                    .filter((scope) => scope !== 'read')
                    .map((scope) => (
                      <label key={scope} className="checkbox-field">
                        <input
                          type="checkbox"
                          checked={scopes.includes(scope)}
                          onChange={(event) =>
                            setScopes(
                              event.target.checked
                                ? [...scopes, scope]
                                : scopes.filter((item) => item !== scope),
                            )
                          }
                        />
                        {mcpScopeLabels[scope]}
                      </label>
                    ))}
                </fieldset>
              )}
              <div className="management-token-actions">
                <Button type="submit" disabled={!space || busy}>
                  Allow access
                </Button>
                <Button type="button" disabled={busy} onClick={() => void respond('deny')}>
                  Deny
                </Button>
              </div>
            </form>
          )}
          {!consent && error && <a href="/">Return to your workspace</a>}
        </div>
      </section>
    </main>
  );
}
