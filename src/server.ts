import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import type { ItemsRepository } from "./items/repository.js";

const config = loadConfig();

const temporaryRepository: ItemsRepository = {
  async list() {
    return [];
  },
  async get() {
    return null;
  },
  async create() {
    throw new Error("database not configured");
  },
  async delete() {
    return false;
  },
};

const app = buildApp({
  version: config.version,
  startedAt: Date.now(),
  readiness: async () => {},
  itemsRepository: temporaryRepository,
});

const shutdown = async (signal: string): Promise<void> => {
  app.log.info({ signal }, "shutdown");
  const forceExit = setTimeout(() => process.exit(1), 10_000);
  forceExit.unref();

  try {
    await app.close();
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
