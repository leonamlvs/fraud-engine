\set ON_ERROR_STOP on

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fraud_engine_app') THEN
    CREATE ROLE fraud_engine_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'fraud_engine_app'
      AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'fraud_engine_app must not have administrative privileges';
  END IF;
END;
$$;

\getenv runtime_password POSTGRES_RUNTIME_PASSWORD
\if :{?runtime_password}
  SELECT length(:'runtime_password') > 0 AS configure_login \gset
  \if :configure_login
    ALTER ROLE fraud_engine_app LOGIN PASSWORD :'runtime_password';
  \endif
\endif
