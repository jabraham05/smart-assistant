-- ID-0 step 3: chat-ui's credential store (docs/memory-wp-id-0-auth-contract.md
-- §3.1, §3.4, §3.7). A dedicated `auth` database, owned by a restricted role
-- `amy_auth` that only chat-ui uses.
--
-- Apply ONCE, as the superuser, with the role's password as a psql variable:
--   psql -U assistant -d postgres -v amy_auth_password="$AUTH_DB_PASSWORD" -f 41-create-auth-db.sql
-- Without the variable the role is created with no password (it can't log in
-- over TCP until `ALTER ROLE amy_auth PASSWORD ...` is run).
--
-- Known limit (recorded in the step 3 design): every other service connects
-- as the superuser `assistant`, which can read any database, `auth` included.
-- amy_auth itself is confined; the store holds SHA-256 hashes of 32-byte
-- random tokens only, never a usable token.

\if :{?amy_auth_password}
CREATE ROLE amy_auth LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD :'amy_auth_password';
\else
CREATE ROLE amy_auth LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
\endif

CREATE DATABASE auth OWNER amy_auth;
REVOKE ALL ON DATABASE auth FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE auth TO amy_auth;

-- amy_auth gets no CONNECT anywhere else. PUBLIC holds CONNECT on every
-- database by default; revoke it on all existing ones except auth. The
-- superuser that every other service uses is unaffected (superusers bypass
-- privilege checks). Databases created later default to PUBLIC CONNECT
-- again; ID-T18's SQL check catches that.
DO $$
DECLARE d text;
BEGIN
  FOR d IN SELECT datname FROM pg_database WHERE NOT datistemplate AND datname <> 'auth' LOOP
    EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', d);
  END LOOP;
END $$;

\connect auth
-- Objects are created BY amy_auth, so it owns them and nothing else does.
SET ROLE amy_auth;

CREATE TABLE auth_credentials (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_sha256     bytea NOT NULL UNIQUE CHECK (octet_length(token_sha256) = 32),
  principal        text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('browser', 'ios')),
  device_name      text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_used_at     timestamptz,
  expires_at       timestamptz NOT NULL,
  revoked_at       timestamptz,
  revoked_reason   text,
  family_id        uuid NOT NULL,
  family_issued_at timestamptz NOT NULL,
  rotated_from     uuid REFERENCES auth_credentials (id),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE INDEX auth_credentials_principal_idx ON auth_credentials (principal);
CREATE INDEX auth_credentials_family_idx ON auth_credentials (family_id);

-- Login-abuse state (§3.7.2). One row per source address, plus the row
-- source = '*global*' for the hourly global counter. Survives restarts.
CREATE TABLE auth_login_attempts (
  source          text PRIMARY KEY,
  window_start    timestamptz NOT NULL,
  failures        integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  next_allowed_at timestamptz
);

-- password_fingerprint (scrypt, salted; never the password or a plain hash
-- of it) and csrf_secret (random; signs the amy_csrf double-submit cookie).
CREATE TABLE auth_meta (
  key   text PRIMARY KEY,
  value text NOT NULL
);

-- Issue, revoke, rotate, login failure. Never a token, hash or password.
CREATE TABLE auth_audit (
  id            bigserial PRIMARY KEY,
  at            timestamptz NOT NULL DEFAULT now(),
  event         text NOT NULL,
  credential_id uuid,
  principal     text,
  source        text,
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX auth_audit_at_idx ON auth_audit (at);

RESET ROLE;
