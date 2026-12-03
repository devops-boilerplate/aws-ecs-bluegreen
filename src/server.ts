import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb, createPool } from "./db/client.js";
import { createItemsRepository } from "./items/repository.js";

const config = loadConfig();
const pool = createPool(config.database);
const repository = createItemsRepository(createDb(pool));

const app = buildApp({
  version: config.version,
  startedAt: Date.now(),
  readiness: async () => {
    await pool.query("SELECT 1");
  },
  itemsRepository: repository,
});

pool.on("error", (error) => {
  app.log.error({ err: error }, "database pool error");
});

const shutdown = async (signal: string): Promise<void> => {
  app.log.info({ signal }, "shutdown");
  const forceExit = setTimeout(() => process.exit(1), 10_000);
  forceExit.unref();

  try {
    await app.close();
    await pool.end();
  } catch (error) {
    app.log.error({ err: error }, "shutdown failed");
    process.exit(1);
  }

  clearTimeout(forceExit);
  process.exit(0);
};

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ host: config.host, port: config.port });
