import type { FastifyInstance } from "fastify";

import type { AppDeps } from "../app.js";

function uptimeSeconds(startedAt: number): number {
  return Math.round((Date.now() - startedAt) / 1000);
}

export function registerHealthRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get("/health", async () => ({
    status: "ok",
    version: deps.version,
    uptimeSeconds: uptimeSeconds(deps.startedAt),
  }));

  app.get("/ready", async (request, reply) => {
    try {
      await deps.readiness();
      return {
        status: "ready",
        version: deps.version,
        uptimeSeconds: uptimeSeconds(deps.startedAt),
      };
    } catch (error) {
      request.log.error({ err: error }, "readiness check failed");
      return reply.status(503).send({
        status: "not_ready",
        version: deps.version,
        uptimeSeconds: uptimeSeconds(deps.startedAt),
      });
    }
  });

  app.get("/", async (_request, reply) =>
    reply.type("text/plain; charset=utf-8").send("Hello from ECS on Fargate!\n"),
  );
}
