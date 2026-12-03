import assert from "node:assert/strict";
import test from "node:test";

import { createPool } from "../src/db/client.js";

test("the IAM pool does not send statement_timeout to RDS Proxy", async () => {
  const pool = createPool({
    iamAuth: true,
    host: "proxy.example.invalid",
    port: 5432,
    database: "app",
    user: "app",
    ssl: true,
    region: "eu-north-1",
  });

  try {
    assert.equal(
      (pool.options as { statement_timeout?: number }).statement_timeout,
      undefined,
    );
    assert.equal(
      (pool.options as { query_timeout?: number }).query_timeout,
      5_000,
    );
  } finally {
    await pool.end();
  }
});
