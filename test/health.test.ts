import assert from "node:assert/strict";
import test from "node:test";

import { buildApp } from "../src/app.js";
import type { ItemsRepository } from "../src/items/repository.js";

const itemsRepository: ItemsRepository = {
  async list() {
    return [];
  },
  async get() {
    return null;
  },
  async create() {
    throw new Error("create is not available in health tests");
  },
  async delete() {
    return false;
  },
};

function app() {
  return buildApp({
    version: "test",
    startedAt: Date.now(),
    readiness: async () => {},
    itemsRepository,
    logger: false,
  });
}

test("GET /health returns the liveness payload", async () => {
  const response = await app().inject({ method: "GET", url: "/health" });

  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"] ?? "", /application\/json/);
  assert.ok(response.headers["x-request-id"]);

  const body = response.json();
  assert.equal(body.status, "ok");
  assert.equal(body.version, "test");
  assert.equal(typeof body.uptimeSeconds, "number");
});

test("GET /ready returns ready when the readiness check passes", async () => {
  const response = await app().inject({ method: "GET", url: "/ready" });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().status, "ready");
});

test("GET /ready returns 503 when the readiness check fails", async () => {
  const instance = buildApp({
    version: "test",
    startedAt: Date.now(),
    readiness: async () => {
      throw new Error("database unavailable");
    },
    itemsRepository: {
      async list() {
        return [];
      },
      async get() {
        return null;
      },
      async create() {
        throw new Error("not used");
      },
      async delete() {
        return false;
      },
    },
    logger: false,
  });

  const response = await instance.inject({ method: "GET", url: "/ready" });

  assert.equal(response.statusCode, 503);
  assert.equal(response.json().status, "not_ready");
});

test("GET / returns the greeting", async () => {
  const response = await app().inject({ method: "GET", url: "/" });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body, "Hello from ECS on Fargate!\n");
});

test("an unknown path returns 404", async () => {
  const response = await app().inject({ method: "GET", url: "/does-not-exist" });

  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error, "not_found");
});

test("a non-read method on /health returns 405", async () => {
  const response = await app().inject({ method: "POST", url: "/health" });

  assert.equal(response.statusCode, 405);
  assert.equal(response.json().error, "method_not_allowed");
});

test("the incoming x-request-id is echoed back", async () => {
  const response = await app().inject({
    method: "GET",
    url: "/health",
    headers: { "x-request-id": "test-request-id" },
  });

  assert.equal(response.headers["x-request-id"], "test-request-id");
});
