import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();

const app = buildApp({
  version: config.version,
  startedAt: Date.now(),
  readiness: async () => {},
});

const shutdown = async (signal: string): Promise<void> => {
  app.log.info({ signal }, "shutdown");
  await app.close();
  process.exit(0);
};

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ host: config.host, port: config.port });
