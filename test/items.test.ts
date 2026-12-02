import assert from "node:assert/strict";
import test from "node:test";

import { buildApp } from "../src/app.js";
import type { Item, ItemsRepository } from "../src/items/repository.js";

function fakeRepository(): ItemsRepository {
  const items = new Map<string, Item>();
  let sequence = 0;

  return {
    async list(limit) {
      return [...items.values()].slice(0, limit);
    },
    async get(id) {
      return items.get(id) ?? null;
    },
    async create(name) {
      sequence += 1;
      const item = {
        id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
        name,
        createdAt: new Date().toISOString(),
      };
      items.set(item.id, item);
      return item;
    },
    async delete(id) {
      return items.delete(id);
    },
  };
}

function app() {
  return buildApp({
    version: "test",
    startedAt: Date.now(),
    readiness: async () => {},
    itemsRepository: fakeRepository(),
    logger: false,
  });
}

test("POST /items creates an item", async () => {
  const response = await app().inject({
    method: "POST",
    url: "/items",
    payload: { name: "first" },
  });

  assert.equal(response.statusCode, 201);
  assert.equal(response.json().item.name, "first");
  assert.match(response.json().item.id, /^[0-9a-f-]{36}$/);
});

test("POST /items rejects an empty name", async () => {
  const response = await app().inject({
    method: "POST",
    url: "/items",
    payload: { name: "   " },
  });

  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error, "bad_request");
});

test("GET /items returns the items", async () => {
  const instance = app();
  await instance.inject({ method: "POST", url: "/items", payload: { name: "one" } });
  await instance.inject({ method: "POST", url: "/items", payload: { name: "two" } });

  const response = await instance.inject({ method: "GET", url: "/items?limit=1" });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().items.length, 1);
});

test("GET /items rejects a limit above 100", async () => {
  const response = await app().inject({ method: "GET", url: "/items?limit=101" });

  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error, "bad_request");
});

test("GET /items/:id returns 404 for an unknown UUID", async () => {
  const response = await app().inject({
    method: "GET",
    url: "/items/00000000-0000-4000-8000-000000000999",
  });

  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error, "not_found");
});

test("GET /items/:id rejects an invalid UUID", async () => {
  const response = await app().inject({ method: "GET", url: "/items/not-a-uuid" });

  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error, "bad_request");
});

test("DELETE /items/:id deletes an item once", async () => {
  const instance = app();
  const created = await instance.inject({
    method: "POST",
    url: "/items",
    payload: { name: "to-delete" },
  });
  const id = created.json().item.id;

  const first = await instance.inject({ method: "DELETE", url: `/items/${id}` });
  const second = await instance.inject({ method: "DELETE", url: `/items/${id}` });

  assert.equal(first.statusCode, 204);
  assert.equal(second.statusCode, 404);
});
