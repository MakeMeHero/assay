-- Local PostgreSQL fixture for the P6 real-RBAC verification.
--
-- This file is applied to a disposable PostgreSQL 16 container. It creates a
-- SELECT-only login role and a function that would write if it were allowed to
-- execute. No production credential or production data is involved.

DROP FUNCTION IF EXISTS public.assay_side_effect();
DROP TABLE IF EXISTS public.audit_log;
DROP TABLE IF EXISTS public.accounts;

CREATE TABLE public.accounts (
  id integer PRIMARY KEY,
  email text NOT NULL,
  api_token text NOT NULL,
  balance numeric(12, 2) NOT NULL
);

INSERT INTO public.accounts (id, email, api_token, balance) VALUES
  (1, 'ada@example.test', 'tok_fixture_ada', 120.50),
  (2, 'bob@example.test', 'tok_fixture_bob', 80.00);

CREATE TABLE public.audit_log (
  id bigserial PRIMARY KEY,
  event text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION public.assay_side_effect()
RETURNS integer
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.audit_log (event) VALUES ('side-effect');
  RETURN 1;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'assay_readonly') THEN
    CREATE ROLE assay_readonly LOGIN;
  END IF;
END
$$;

ALTER ROLE assay_readonly WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- TEMP is granted to PUBLIC by default and is a write path; a SELECT-only
-- verification role must not have it.
REVOKE TEMP ON DATABASE assay FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

GRANT CONNECT ON DATABASE assay TO assay_readonly;
GRANT USAGE ON SCHEMA public TO assay_readonly;
GRANT SELECT ON public.accounts TO assay_readonly;
GRANT SELECT ON public.audit_log TO assay_readonly;
GRANT EXECUTE ON FUNCTION public.assay_side_effect() TO assay_readonly;