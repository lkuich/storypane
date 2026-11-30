CREATE TABLE mcp_clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  redirect_uris text[] NOT NULL,
  UNIQUE (name, redirect_uris)
);
