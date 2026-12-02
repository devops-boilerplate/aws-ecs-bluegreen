import type { FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { z } from "zod";

import type { ItemsRepository } from "../items/repository.js";

const ItemSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  createdAt: z.string().datetime(),
});

const CreateBody = z.object({
  name: z.string().trim().min(1).max(200),
});

const ListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const IdParams = z.object({
  id: z.string().uuid(),
});

export function registerItemsRoutes(
  app: FastifyInstance,
  repository: ItemsRepository,
): void {
  const server = app.withTypeProvider<ZodTypeProvider>();
  server.setValidatorCompiler(validatorCompiler);
  server.setSerializerCompiler(serializerCompiler);

  server.post(
    "/items",
    { schema: { body: CreateBody, response: { 201: z.object({ item: ItemSchema }) } } },
    async (request, reply) => {
      const item = await repository.create(request.body.name);
      return reply.status(201).send({ item });
    },
  );

  server.get(
    "/items",
    {
      schema: {
        querystring: ListQuery,
        response: { 200: z.object({ items: z.array(ItemSchema) }) },
      },
    },
    async (request) => ({ items: await repository.list(request.query.limit) }),
  );

  server.get(
    "/items/:id",
    {
      schema: {
        params: IdParams,
        response: {
          200: z.object({ item: ItemSchema }),
          404: z.object({ error: z.literal("not_found") }),
        },
      },
    },
    async (request, reply) => {
      const item = await repository.get(request.params.id);
      if (!item) {
        return reply.status(404).send({ error: "not_found" });
      }
      return { item };
    },
  );

  server.delete(
    "/items/:id",
    { schema: { params: IdParams } },
    async (request, reply) => {
      const deleted = await repository.delete(request.params.id);
      if (!deleted) {
        return reply.status(404).send({ error: "not_found" });
      }
      return reply.status(204).send();
    },
  );
}
