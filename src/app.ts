import { randomUUID } from "node:crypto";

import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import helmet from "@fastify/helmet";

import { registerHealthRoutes } from "./routes/health.js";
import { registerItemsRoutes } from "./routes/items.js";
import type { ItemsRepository } from "./items/repository.js";

export interface AppDeps {
  version: string;
  startedAt: number;
  readiness: () => Promise<void>;
  itemsRepository: ItemsRepository;
  logger?: boolean;
}

const READ_ONLY_PATHS = new Set(["/", "/health", "/ready"]);
const ITEM_PATH = /^\/items\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: deps.logger ?? true,
    requestIdHeader: "x-request-id",
    genReqId: () => randomUUID(),
  });

  app.register(helmet);

  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("x-request-id", request.id);
    reply.header("cache-control", "no-store");
    return payload;
  });

  app.setNotFoundHandler((request, reply) => {
    const path = new URL(request.url, "http://localhost").pathname;
    const method = request.method;

    if (READ_ONLY_PATHS.has(path) && !["GET", "HEAD"].includes(method)) {
      return reply.status(405).send({ error: "method_not_allowed" });
    }

    if (path === "/items" && !["GET", "POST"].includes(method)) {
      return reply.status(405).send({ error: "method_not_allowed" });
    }

    if (ITEM_PATH.test(path) && !["GET", "DELETE"].includes(method)) {
      return reply.status(405).send({ error: "method_not_allowed" });
    }

    return reply.status(404).send({ error: "not_found" });
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.validation) {
      return reply.status(400).send({ error: "bad_request" });
    }

    const statusCode = error.statusCode ?? 500;
    if (statusCode >= 500) {
      request.log.error({ err: error }, "request failed");
    }
    return reply.status(statusCode).send({
      error: statusCode < 500 ? "bad_request" : "internal_error",
    });
  });

  registerHealthRoutes(app, deps);
  registerItemsRoutes(app, deps.itemsRepository);
  return app;
}
