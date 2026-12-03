import { Signer } from "@aws-sdk/rds-signer";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema.js";

export interface DatabaseConfig {
  iamAuth: boolean;
  host?: string;
  port: number;
  database: string;
  user: string;
  password?: string;
  databaseUrl?: string;
  ssl: boolean;
  region: string;
}

export function createTokenProvider(signer: {
  getAuthToken(): Promise<string>;
}): () => Promise<string> {
  return () => signer.getAuthToken();
}

export function createPool(config: DatabaseConfig): Pool {
  const common = {
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    // RDS Proxy rejects the statement_timeout startup option with
    // "0A000 Feature not supported". query_timeout is enforced client-side
    // by pg and is never sent to the server.
    query_timeout: 5_000,
    application_name: "aws-ecs-bluegreen",
  } as const;

  if (config.iamAuth) {
    const signer = new Signer({
      hostname: config.host!,
      port: config.port,
      username: config.user,
      region: config.region,
    });

    return new Pool({
      ...common,
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: createTokenProvider(signer),
      ssl: { rejectUnauthorized: true },
    });
  }

  if (config.databaseUrl) {
    return new Pool({
      ...common,
      connectionString: config.databaseUrl,
      ssl: config.ssl ? { rejectUnauthorized: true } : false,
    });
  }

  return new Pool({
    ...common,
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    ssl: config.ssl ? { rejectUnauthorized: true } : false,
  });
}

export function createDb(pool: Pool): NodePgDatabase<typeof schema> {
  return drizzle(pool, { schema });
}
