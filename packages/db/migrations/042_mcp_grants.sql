CREATE TABLE mcp_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  space_id uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES "user"(id),
  client_id uuid NOT NULL,
  client_name text NOT NULL,
  redirect_uri text NOT NULL,
  resource text NOT NULL,
  scopes text[] NOT NULL,
  challenge text NOT NULL,
  code_hash text UNIQUE,
  code_expires_at timestamptz NOT NULL,
  access_hash text UNIQUE,
  access_expires_at timestamptz,
  refresh_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX mcp_grants_space ON mcp_grants(space_id, user_id);

CREATE TABLE mcp_refresh_tokens (
  token_hash text PRIMARY KEY,
  grant_id uuid NOT NULL REFERENCES mcp_grants(id) ON DELETE CASCADE,
  used_at timestamptz
);

CREATE TABLE mcp_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  space_id uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  grant_id uuid NOT NULL,
  user_id text NOT NULL,
  event text NOT NULL CHECK (event IN ('grant','refresh','revoke','write')),
  method text,
  resource text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
