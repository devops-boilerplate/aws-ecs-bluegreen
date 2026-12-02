import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";

import { createDb } from "../../src/db/client.js";
import { createItemsRepository } from "../../src/items/repository.js";

const databaseUrl = process.env.DATABASE_URL;

test("the items repository persists and deletes items", { skip: !databaseUrl }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  const repository = createItemsRepository(createDb(pool));

  try {
    await pool.query("TRUNCATE TABLE items");

    const created = await repository.create("persisted");
    assert.equal(created.name, "persisted");

    const fetched = await repository.get(created.id);
    assert.deepEqual(fetched, created);

    const listed = await repository.list(10);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.id, created.id);

    assert.equal(await repository.delete(created.id), true);
    assert.equal(await repository.delete(created.id), false);
    assert.equal(await repository.get(created.id), null);
  } finally {
    await pool.end();
  }
});
