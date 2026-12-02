import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client, Pool } from "pg";

const LOCK_ID = 721304;
const MIGRATIONS_FOLDER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "drizzle",
);
const APP_USER = process.env.APP_DB_USER ?? "app";
const DATABASE_NAME = process.env.DB_NAME ?? "app";
const ENSURE_APP_ROLE = process.env.ENSURE_APP_ROLE === "true";
const DB_SSL = process.env.DB_SSL !== "false";

function assertIdentifier(value: string): void {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) {
    throw new Error(`invalid SQL identifier: ${value}`);
  }
}

function sslConfig(): false | { ca?: string; rejectUnauthorized: true } {
  if (!DB_SSL) {
    return false;
  }

  const caPath = process.env.DB_CA_PATH;
  if (!caPath) {
    return { rejectUnauthorized: true };
  }

  return { ca: readFileSync(caPath, "utf8"), rejectUnauthorized: true };
}

function connectionConfig() {
  if (process.env.DATABASE_URL) {
    return {
      connectionString: process.env.DATABASE_URL,
      ssl: sslConfig(),
      connectionTimeoutMillis: 5_000,
    };
  }

  return {
    host: process.env.MIGRATION_DB_HOST,
    port: Number(process.env.MIGRATION_DB_PORT ?? "5432"),
    user: process.env.MIGRATION_DB_USER,
    password: process.env.MIGRATION_DB_PASSWORD,
    database: DATABASE_NAME,
    ssl: sslConfig(),
    connectionTimeoutMillis: 5_000,
  };
}

async function ensureAppRole(client: Client): Promise<void> {
  assertIdentifier(APP_USER);
  assertIdentifier(DATABASE_NAME);

  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${APP_USER}') THEN
        CREATE ROLE ${APP_USER} LOGIN;
      END IF;
    END
    $$;
  `);
  await client.query(`ALTER ROLE ${APP_USER} LOGIN`);
  await client.query(`GRANT rds_iam TO ${APP_USER}`);
  await client.query(`GRANT CONNECT ON DATABASE ${DATABASE_NAME} TO ${APP_USER}`);
  await client.query(`GRANT USAGE ON SCHEMA public TO ${APP_USER}`);
}

async function grantAppPrivileges(client: Client): Promise<void> {
  await client.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_USER}`,
  );
  await client.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP_USER}`,
  );
  await client.query(
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_USER}`,
  );
  await client.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${APP_USER}`,
  );
}

async function main(): Promise<void> {
  const lockClient = new Client(connectionConfig());
  const pool = new Pool(connectionConfig());
  await lockClient.connect();

  try {
    await lockClient.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);

    if (ENSURE_APP_ROLE) {
      await ensureAppRole(lockClient);
    }

    const db = drizzle(pool);
    await migrate(db, {
      migrationsFolder: MIGRATIONS_FOLDER,
    });

    if (ENSURE_APP_ROLE) {
      await grantAppPrivileges(lockClient);
    }

    console.log("database migrations applied");
  } finally {
    await lockClient
      .query("SELECT pg_advisory_unlock($1)", [LOCK_ID])
      .catch(() => {});
    await lockClient.end();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
