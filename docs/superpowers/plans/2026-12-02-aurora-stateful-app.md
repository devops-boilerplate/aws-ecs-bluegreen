# Application stateful Aurora PostgreSQL — plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal :** transformer `aws-ecs-bluegreen` en une application CRUD stateful TypeScript/Fastify adossée à Aurora PostgreSQL Serverless v2 avec RDS Proxy, migrations Drizzle versionnées et pipeline CI/CD complet.

**Architecture :** l'app tourne sur ECS Fargate ARM64, se connecte à Aurora via RDS Proxy en auth IAM de bout en bout, et applique ses migrations via une tâche ECS one-off avant chaque rollout. Terraform crée la base, le proxy, les rôles et les security groups dans le module `app` existant.

**Tech Stack :** Node.js 24, TypeScript strict, Fastify 5, Zod, Drizzle ORM, Drizzle Kit, `pg`, `@aws-sdk/rds-signer`, Aurora PostgreSQL 17.x Serverless v2, RDS Proxy, Terraform 1.15.5, GitHub Actions.

**Spec :** `docs/superpowers/specs/2026-12-02-aurora-stateful-app-design.md`

## Global Constraints

- Compte AWS unique `682227955413`, région `eu-north-1`, profil local `dev-admin`.
- Ne jamais lire ni écrire dans les comptes IAM Identity Center (`dev` 172484917540, `stage` 799322938641, `prod` 720928668014, `apex`/`apex-base` 416755312190, org 055703082168).
- Environnement de test temporaire : `deletion_protection = false`, `skip_final_snapshot = true`, clés AWS-managed, backups 7 jours.
- Docs en français ; code, workflows et commits en anglais.
- Aucun mot de passe DB applicatif : auth IAM de bout en bout via RDS Proxy. Le seul secret DB est le master RDS-managed, lu uniquement par la tâche de migration.
- Les migrations sont générées par Drizzle Kit, commitées, et appliquées par `drizzle-orm` migrator, jamais au démarrage de l'app.
- Les migrations doivent être compatibles blue/green : ajouts additifs d'abord, suppressions dans une release ultérieure.
- Le check requis `Terraform plan (dev)` de `main` conserve son nom.
- Coût estimé : 150-170 $/mois tant que le test tourne. Confirmation explicite avant tout `terraform apply`.
- Node.js 24 et Terraform 1.15.5.

## Review Focus

1. **Token IAM expiré sur une connexion longue** : une connexion `pg` existante reste authentifiée ; toute nouvelle connexion doit générer un token frais. Test : le pool appelle la fonction `password` à chaque nouvelle connexion (test unitaire avec un signer factice).
2. **DB indisponible pendant un failover** : `/health` reste 200 (liveness), `/ready` renvoie 503 ; les target groups ALB sondent `/ready`, donc CodeDeploy ne bascule pas vers une cible sans base, tandis que le health check du conteneur ECS reste `/health`. Le smoke test réessaie et le proxy réachemine. Test : readiness qui rejette → 503.
3. **Migration appliquée pendant un canary** : l'ancienne version doit continuer à fonctionner avec le nouveau schéma. Test : la migration de la table `items` est strictement additive et la revue vérifie qu'aucune colonne utilisée par l'ancienne version n'est supprimée.
4. **Entrées malformées** : UUID invalide, nom vide ou > 200, `limit` > 100, corps JSON trop gros → 400/413, jamais 500. Tests de routes.
5. **Migrations concurrentes** : deux tâches de migration simultanées doivent se sérialiser sur `pg_advisory_lock`. Test : lancement de deux migrators contre le PostgreSQL local et vérification qu'aucune erreur de schéma n'apparaît.
6. **Fuite de credentials** : aucun `DB_PASSWORD` dans la task definition de l'app, aucun mot de passe dans le state Terraform hors secret RDS-managed. Vérification grep dans les tests de validation.

---

### Task 0: Branche et commit du design

**Files :**
- Create : `docs/superpowers/specs/2026-12-02-aurora-stateful-app-design.md`
- Create : `docs/superpowers/plans/2026-12-02-aurora-stateful-app.md`

**Interfaces :**
- Consumes : rien.
- Produces : une branche `feat/aurora-stateful-app` avec le design et le plan versionnés.

- [ ] **Step 1: Créer la branche**

```bash
cd /home/eliot/Programming/Perso/AWS/aws-ecs-bluegreen
git switch -c feat/aurora-stateful-app
```

- [ ] **Step 2: Vérifier l'état**

Run: `git status -sb`
Expected: `## feat/aurora-stateful-app`, avec seulement `docs/superpowers/` non suivi.

- [ ] **Step 3: Commiter le design et le plan**

```bash
git add docs/superpowers/specs/2026-12-02-aurora-stateful-app-design.md \
  docs/superpowers/plans/2026-12-02-aurora-stateful-app.md
git commit -m "Document the Aurora stateful app design"
```

- [ ] **Step 4: Vérifier le commit**

Run: `git log --oneline -1`
Expected: `Document the Aurora stateful app design`.

---

### Task 1: Socle TypeScript + Fastify

**Files :**
- Modify : `package.json`
- Modify : `eslint.config.js`
- Modify : `Dockerfile`
- Modify : `.dockerignore`
- Modify : `.gitignore`
- Create : `tsconfig.json`
- Create : `src/config.ts`
- Create : `src/app.ts`
- Create : `src/server.ts`
- Create : `src/routes/health.ts`
- Create : `test/health.test.ts`
- Delete : `server.js`, `test/server.test.js`

**Interfaces :**
- Consumes : rien.
- Produces :
  - `buildApp(deps: AppDeps): FastifyInstance`
  - `AppDeps { version: string; startedAt: number; readiness: () => Promise<void>; logger?: boolean }`
  - `loadConfig(env?: NodeJS.ProcessEnv): Config`
  - routes `/health`, `/ready`, `/`, handler 404/405/400.

- [ ] **Step 1: Écrire le test qui échoue**

Créer `test/health.test.ts` :

```typescript
import assert from "node:assert/strict";
import test from "node:test";

import { buildApp } from "../src/app.js";

function app() {
  return buildApp({
    version: "test",
    startedAt: Date.now(),
    readiness: async () => {},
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
```

- [ ] **Step 2: Lancer le test pour vérifier l'échec**

Run: `npm test`
Expected: FAIL, `Cannot find module '../src/app.js'` ou `tsx` absent.

- [ ] **Step 3: Mettre en place le projet TypeScript**

```bash
npm install fastify @fastify/helmet
npm install -D typescript tsx @types/node@^24 @eslint/js eslint globals typescript-eslint
```

Remplacer `package.json` par :

```json
{
  "name": "aws-ecs-bluegreen",
  "version": "2.0.0",
  "description": "Stateful Node.js API on ECS Fargate with Aurora PostgreSQL",
  "type": "module",
  "main": "dist/server.js",
  "scripts": {
    "start": "node dist/server.js",
    "dev": "node --env-file-if-exists=.env --import tsx --watch src/server.ts",
    "clean": "rm -rf dist",
    "build": "npm run clean && tsc -p tsconfig.json",
    "test": "tsx --test test/*.test.ts",
    "test:db": "tsx --test test/db/*.test.ts",
    "lint": "eslint ."
  },
  "engines": {
    "node": ">=24"
  },
  "license": "ISC"
}
```

Créer `tsconfig.json` :

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "lib": ["ES2022"],
    "types": ["node"],
    "rootDir": "src",
    "outDir": "dist",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitOverride": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true,
    "sourceMap": true,
    "declaration": false
  },
  "include": ["src/**/*.ts"],
  "exclude": ["node_modules", "dist", "test"]
}
```

Remplacer `eslint.config.js` par :

```javascript
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules/**", "dist/**", "coverage/**", "infra/**", "drizzle/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "module",
      globals: { ...globals.node },
    },
    rules: {
      "no-console": "off",
    },
  },
);
```

- [ ] **Step 4: Implémenter la config, l'app et le serveur**

Créer `src/config.ts` :

```typescript
export interface Config {
  host: string;
  port: number;
  version: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid PORT: ${env.PORT}`);
  }

  return {
    host: env.HOST ?? "0.0.0.0",
    port,
    version: env.APP_VERSION ?? "dev",
  };
}
```

Créer `src/routes/health.ts` :

```typescript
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
```

Créer `src/app.ts` :

```typescript
import { randomUUID } from "node:crypto";

import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import helmet from "@fastify/helmet";

import { registerHealthRoutes } from "./routes/health.js";

export interface AppDeps {
  version: string;
  startedAt: number;
  readiness: () => Promise<void>;
  logger?: boolean;
}

const READ_ONLY_PATHS = new Set(["/", "/health", "/ready"]);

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
  return app;
}
```

Créer `src/server.ts` :

```typescript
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
```

Supprimer les anciens fichiers :

```bash
git rm server.js test/server.test.js
```

- [ ] **Step 5: Lancer les tests, le lint et le build**

Run: `npm test`
Expected: 6 tests passent.

Run: `npm run lint`
Expected: aucune sortie.

Run: `npm run build`
Expected: `dist/server.js`, `dist/app.js`, `dist/routes/health.js` créés, aucune erreur TypeScript.

- [ ] **Step 6: Mettre à jour le Dockerfile**

Remplacer `Dockerfile` par :

```dockerfile
# syntax=docker/dockerfile:1

# ---- Build stage ----
FROM node:24-alpine AS build

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- Production dependencies ----
FROM node:24-alpine AS deps

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

# ---- Runtime stage ----
FROM node:24-alpine AS runtime

ARG APP_VERSION=dev

LABEL org.opencontainers.image.title="aws-ecs-bluegreen" \
      org.opencontainers.image.description="Stateful Node.js API on AWS ECS Fargate" \
      org.opencontainers.image.source="https://github.com/devops-boilerplate/aws-ecs-bluegreen" \
      org.opencontainers.image.version="${APP_VERSION}"

RUN addgroup -S appgroup && adduser -S appuser -G appgroup

RUN rm -rf \
      /usr/local/lib/node_modules/npm \
      /usr/local/lib/node_modules/corepack \
      /usr/local/lib/node_modules/yarn \
      /opt/yarn-v1.22.22 \
      /usr/local/bin/npm \
      /usr/local/bin/npx \
      /usr/local/bin/corepack \
      /usr/local/bin/yarn \
      /usr/local/bin/yarnpkg

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package*.json ./

USER appuser

ENV NODE_ENV=production \
    PORT=8080 \
    APP_VERSION=${APP_VERSION}

EXPOSE 8080

STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["wget", "--no-verbose", "--tries=1", "--spider", "http://127.0.0.1:8080/health"]

CMD ["node", "dist/server.js"]
```

Ajouter à `.dockerignore` :

```text
dist
coverage
test
.env
.env.*
.superpowers
```

- [ ] **Step 7: Vérifier l'image**

Run: `docker build -t aws-ecs-bluegreen:test .`
Expected: build réussi.

- [ ] **Step 8: Commiter**

```bash
git add package.json package-lock.json tsconfig.json eslint.config.js Dockerfile .dockerignore .gitignore src test
git commit -m "Move the app to TypeScript and Fastify"
```

---

### Task 2: Schéma Drizzle, migrations et CRUD items

**Files :**
- Create : `drizzle.config.ts`
- Create : `src/db/schema.ts`
- Create : `src/items/repository.ts`
- Create : `src/routes/items.ts`
- Create : `test/items.test.ts`
- Modify : `src/app.ts`
- Modify : `src/routes/health.ts` si nécessaire pour les types partagés
- Modify : `Dockerfile` (copier `drizzle/`)
- Generated : `drizzle/0000_*.sql`, `drizzle/meta/*`

**Interfaces :**
- Consumes : `buildApp(deps)` de Task 1.
- Produces :
  - `Item { id: string; name: string; createdAt: string }`
  - `ItemsRepository { list(limit: number): Promise<Item[]>; get(id: string): Promise<Item | null>; create(name: string): Promise<Item>; delete(id: string): Promise<boolean> }`
  - `createItemsRepository(db: NodePgDatabase<typeof schema>): ItemsRepository`
  - `registerItemsRoutes(app, repository)`.
  - `AppDeps` gagne `itemsRepository: ItemsRepository`.

- [ ] **Step 1: Installer Drizzle et `pg`**

```bash
npm install drizzle-orm pg zod fastify-type-provider-zod
npm install -D drizzle-kit @types/pg
```

- [ ] **Step 2: Écrire le test qui échoue**

Créer `test/items.test.ts` avec un faux repository :

```typescript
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
```

- [ ] **Step 3: Lancer le test pour vérifier l'échec**

Run: `npm test`
Expected: FAIL, `src/items/repository.js` absent et `itemsRepository` inconnu.

- [ ] **Step 4: Créer le schéma et la config Drizzle**

Créer `src/db/schema.ts` :

```typescript
import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const items = pgTable(
  "items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("items_created_at_idx").on(table.createdAt, table.id),
    check("items_name_check", sql`char_length(${table.name}) between 1 and 200`),
  ],
);

export type ItemRow = typeof items.$inferSelect;
```

Créer `drizzle.config.ts` :

```typescript
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url:
      process.env.DATABASE_URL ??
      "postgres://postgres:postgres@localhost:5433/app",
  },
});
```

Générer la migration :

```bash
npm run db:generate
```

Ajouter au `package.json` :

```json
"db:generate": "drizzle-kit generate",
"db:migrate": "node dist/db/migrate.js",
"db:migrate:dev": "node --env-file=.env --import tsx src/db/migrate.ts"
```

Vérifier le SQL généré :

```bash
grep -q 'CREATE TABLE "items"' drizzle/0000_*.sql
grep -q 'items_created_at_idx' drizzle/0000_*.sql
grep -q 'items_name_check' drizzle/0000_*.sql
! grep -Eiq 'drop table|drop column|alter column .* drop' drizzle/0000_*.sql
```

Expected: les quatre commandes passent ; la migration initiale est strictement additive.

- [ ] **Step 5: Implémenter le repository**

Créer `src/items/repository.ts` :

```typescript
import { desc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { items, type ItemRow } from "../db/schema.js";

export interface Item {
  id: string;
  name: string;
  createdAt: string;
}

export interface ItemsRepository {
  list(limit: number): Promise<Item[]>;
  get(id: string): Promise<Item | null>;
  create(name: string): Promise<Item>;
  delete(id: string): Promise<boolean>;
}

function toItem(row: ItemRow): Item {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
  };
}

export function createItemsRepository(
  db: NodePgDatabase<typeof import("../db/schema.js")>,
): ItemsRepository {
  return {
    async list(limit) {
      const rows = await db
        .select()
        .from(items)
        .orderBy(desc(items.createdAt), desc(items.id))
        .limit(limit);
      return rows.map(toItem);
    },

    async get(id) {
      const rows = await db.select().from(items).where(eq(items.id, id)).limit(1);
      return rows[0] ? toItem(rows[0]) : null;
    },

    async create(name) {
      const rows = await db.insert(items).values({ name }).returning();
      return toItem(rows[0]!);
    },

    async delete(id) {
      const rows = await db
        .delete(items)
        .where(eq(items.id, id))
        .returning({ id: items.id });
      return rows.length > 0;
    },
  };
}
```

- [ ] **Step 6: Implémenter les routes items**

Créer `src/routes/items.ts` :

```typescript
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
        response: { 200: z.object({ item: ItemSchema }) },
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
```

- [ ] **Step 7: Brancher le repository dans l'app**

Modifier `src/app.ts` :

```typescript
import type { ItemsRepository } from "./items/repository.js";
import { registerItemsRoutes } from "./routes/items.js";

export interface AppDeps {
  version: string;
  startedAt: number;
  readiness: () => Promise<void>;
  itemsRepository: ItemsRepository;
  logger?: boolean;
}
```

Dans `buildApp`, après `registerHealthRoutes(app, deps);` :

```typescript
  registerItemsRoutes(app, deps.itemsRepository);
```

Mettre à jour le helper `app()` de `test/health.test.ts` pour fournir un
`itemsRepository` factice (les quatre méthodes de `ItemsRepository`, avec des
retours vides ou une erreur pour `create`). Sinon, les tests de santé
existants appellent `buildApp` sans le nouveau champ requis.

Réintroduire aussi, dans le `setNotFoundHandler` de `src/app.ts`, les branches
405 retirées en Task 1 : `/items` n'accepte que `GET`/`POST`, et
`/items/:id` (UUID) n'accepte que `GET`/`DELETE`. Sans elles, Fastify répond
404 au lieu de 405 pour les méthodes non supportées.

- [ ] **Step 8: Mettre à jour le serveur**

Modifier `src/server.ts` pour fournir un repository temporaire tant que Task 3 n'a pas branché la DB :

```typescript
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
```

- [ ] **Step 9: Lancer les tests, le lint et le build**

Run: `npm test`
Expected: 13 tests passent.

Run: `npm run lint`
Expected: aucune sortie.

Run: `npm run build`
Expected: succès.

- [ ] **Step 10: Copier les migrations dans l'image**

Dans `Dockerfile`, après `COPY --from=build /app/dist ./dist` :

```dockerfile
COPY drizzle ./drizzle
```

- [ ] **Step 11: Commiter**

```bash
git add package.json package-lock.json drizzle.config.ts drizzle src test Dockerfile
git commit -m "Add the items schema, migrations and CRUD API"
```

---

### Task 3: Client DB, readiness et migrations

**Files :**
- Create : `src/db/client.ts`
- Create : `src/db/migrate.ts`
- Create : `test/db/items.repository.test.ts`
- Create : `test/token-provider.test.ts`
- Create : `compose.yaml`
- Modify : `src/config.ts`
- Modify : `src/server.ts`
- Modify : `Dockerfile` (bundle CA RDS)
- Modify : `.github/workflows/ci.yml`

**Interfaces :**
- Consumes : `ItemsRepository`, `createItemsRepository`, `items` schema, `AppDeps.readiness`.
- Produces :
  - `DatabaseConfig` et `createPool(config): Pool`
  - `createDb(pool): NodePgDatabase<typeof schema>`
  - `loadConfig` avec les champs DB
  - `src/db/migrate.ts` exécutable via `node dist/db/migrate.js`
  - job CI `db` et `db-schema-drift`.

- [ ] **Step 1: Écrire les tests qui échouent**

Créer `test/db/items.repository.test.ts` :

```typescript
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
```

Ajouter aussi dans `test/health.test.ts` un test `/ready` 503 :

```typescript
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
```

Créer `test/token-provider.test.ts` :

```typescript
import assert from "node:assert/strict";
import test from "node:test";

import { createTokenProvider } from "../src/db/client.js";

test("the token provider fetches a fresh token on each call", async () => {
  const tokens = ["token-one", "token-two"];
  let calls = 0;

  const provider = createTokenProvider({
    async getAuthToken() {
      return tokens[calls++]!;
    },
  });

  assert.equal(await provider(), "token-one");
  assert.equal(await provider(), "token-two");
  assert.equal(calls, 2);
});
```

- [ ] **Step 2: Lancer les tests pour vérifier l'échec**

Run: `npm test`
Expected: FAIL, `src/db/client.js` absent.

Run: `DATABASE_URL=postgres://postgres:postgres@localhost:5433/app npm run test:db`
Expected: FAIL, module absent.

- [ ] **Step 3: Implémenter le client DB**

Installer le signer IAM :

```bash
npm install @aws-sdk/rds-signer
```

Créer `src/db/client.ts` :

```typescript
import { Signer } from "@aws-sdk/rds-signer";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema.js";

export interface DatabaseConfig {
  iamAuth: boolean;
  host?: string;
  port: number;
  database: string;
  user: string;
  password?: string;
  databaseUrl?: string;
  ssl: boolean;
  region: string;
}

export function createTokenProvider(signer: {
  getAuthToken(): Promise<string>;
}): () => Promise<string> {
  return () => signer.getAuthToken();
}

export function createPool(config: DatabaseConfig): Pool {
  const common = {
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    // RDS Proxy rejects the statement_timeout startup option with
    // "0A000 Feature not supported". query_timeout is enforced client-side
    // by pg and is never sent to the server.
    query_timeout: 5_000,
    application_name: "aws-ecs-bluegreen",
  } as const;

  if (config.iamAuth) {
    const signer = new Signer({
      hostname: config.host!,
      port: config.port,
      username: config.user,
      region: config.region,
    });

    return new Pool({
      ...common,
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: createTokenProvider(signer),
      ssl: { rejectUnauthorized: true },
    });
  }

  if (config.databaseUrl) {
    return new Pool({
      ...common,
      connectionString: config.databaseUrl,
      ssl: config.ssl ? { rejectUnauthorized: true } : false,
    });
  }

  return new Pool({
    ...common,
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    ssl: config.ssl ? { rejectUnauthorized: true } : false,
  });
}

export function createDb(pool: Pool): NodePgDatabase<typeof schema> {
  return drizzle(pool, { schema });
}
```

- [ ] **Step 4: Étendre la config**

Remplacer `src/config.ts` par une config validée avec Zod :

```typescript
import { z } from "zod";

import type { DatabaseConfig } from "./db/client.js";

const EnvSchema = z
  .object({
    HOST: z.string().default("0.0.0.0"),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    APP_VERSION: z.string().default("dev"),
    AWS_REGION: z.string().default("eu-north-1"),
    DB_IAM_AUTH: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    DB_HOST: z.string().optional(),
    DB_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
    DB_NAME: z.string().default("app"),
    DB_USER: z.string().default("app"),
    DB_PASSWORD: z.string().optional(),
    DATABASE_URL: z.string().optional(),
    DB_SSL: z
      .enum(["true", "false"])
      .default("true")
      .transform((value) => value === "true"),
  })
  .superRefine((value, ctx) => {
    if (value.DB_IAM_AUTH && value.DATABASE_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "DATABASE_URL must not be set when DB_IAM_AUTH=true",
      });
    }
    if (!value.DATABASE_URL && !value.DB_HOST) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "DB_HOST or DATABASE_URL is required",
      });
    }
    if (
      !value.DATABASE_URL &&
      !value.DB_IAM_AUTH &&
      !value.DB_PASSWORD
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "DB_PASSWORD is required without IAM authentication",
      });
    }
  });

export interface Config {
  host: string;
  port: number;
  version: string;
  region: string;
  database: DatabaseConfig;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.parse(env);

  return {
    host: parsed.HOST,
    port: parsed.PORT,
    version: parsed.APP_VERSION,
    region: parsed.AWS_REGION,
    database: {
      iamAuth: parsed.DB_IAM_AUTH,
      host: parsed.DB_HOST,
      port: parsed.DB_PORT,
      database: parsed.DB_NAME,
      user: parsed.DB_USER,
      password: parsed.DB_PASSWORD,
      databaseUrl: parsed.DATABASE_URL,
      ssl: parsed.DB_SSL,
      region: parsed.AWS_REGION,
    },
  };
}
```

- [ ] **Step 5: Brancher le serveur sur la DB**

Remplacer `src/server.ts` par :

```typescript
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
```

- [ ] **Step 6: Implémenter le script de migration**

Créer `src/db/migrate.ts` :

```typescript
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client, Pool } from "pg";

const LOCK_ID = 721304;
const MIGRATIONS_FOLDER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "drizzle",
);
const APP_USER = process.env.APP_DB_USER ?? "app";
const DATABASE_NAME = process.env.DB_NAME ?? "app";
const ENSURE_APP_ROLE = process.env.ENSURE_APP_ROLE === "true";
const DB_SSL = process.env.DB_SSL !== "false";

function assertIdentifier(value: string): void {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) {
    throw new Error(`invalid SQL identifier: ${value}`);
  }
}

function sslConfig(): false | { ca?: string; rejectUnauthorized: true } {
  if (!DB_SSL) {
    return false;
  }

  const caPath = process.env.DB_CA_PATH;
  if (!caPath) {
    return { rejectUnauthorized: true };
  }

  return { ca: readFileSync(caPath, "utf8"), rejectUnauthorized: true };
}

function connectionConfig() {
  if (process.env.DATABASE_URL) {
    return {
      connectionString: process.env.DATABASE_URL,
      ssl: sslConfig(),
      connectionTimeoutMillis: 5_000,
    };
  }

  return {
    host: process.env.MIGRATION_DB_HOST,
    port: Number(process.env.MIGRATION_DB_PORT ?? "5432"),
    user: process.env.MIGRATION_DB_USER,
    password: process.env.MIGRATION_DB_PASSWORD,
    database: DATABASE_NAME,
    ssl: sslConfig(),
    connectionTimeoutMillis: 5_000,
  };
}

async function ensureAppRole(client: Client): Promise<void> {
  assertIdentifier(APP_USER);
  assertIdentifier(DATABASE_NAME);

  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${APP_USER}') THEN
        CREATE ROLE ${APP_USER} LOGIN;
      END IF;
    END
    $$;
  `);
  await client.query(`ALTER ROLE ${APP_USER} LOGIN`);
  await client.query(`GRANT rds_iam TO ${APP_USER}`);
  await client.query(`GRANT CONNECT ON DATABASE ${DATABASE_NAME} TO ${APP_USER}`);
  await client.query(`GRANT USAGE ON SCHEMA public TO ${APP_USER}`);
}

async function grantAppPrivileges(client: Client): Promise<void> {
  await client.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_USER}`,
  );
  await client.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP_USER}`,
  );
  await client.query(
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_USER}`,
  );
  await client.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${APP_USER}`,
  );
}

async function main(): Promise<void> {
  const lockClient = new Client(connectionConfig());
  const pool = new Pool(connectionConfig());
  await lockClient.connect();

  try {
    await lockClient.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);

    if (ENSURE_APP_ROLE) {
      await ensureAppRole(lockClient);
    }

    const db = drizzle(pool);
    await migrate(db, {
      migrationsFolder: MIGRATIONS_FOLDER,
    });

    if (ENSURE_APP_ROLE) {
      await grantAppPrivileges(lockClient);
    }

    console.log("database migrations applied");
  } finally {
    await lockClient
      .query("SELECT pg_advisory_unlock($1)", [LOCK_ID])
      .catch(() => {});
    await lockClient.end();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
```

Note : en local et en CI, `ENSURE_APP_ROLE=false` et `DB_SSL=false`, donc `rds_iam` n'est pas appelé. En AWS, `DB_CA_PATH` pointe vers le bundle RDS copié dans l'image ; le client de verrou et le pool utilisent la même configuration SSL.

- [ ] **Step 7: Ajouter le bundle CA RDS à l'image**

Dans `Dockerfile`, ajouter une étape avant le runtime :

```dockerfile
FROM node:24-alpine AS certs
RUN wget -qO /global-bundle.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem
```

Dans le runtime, après `COPY drizzle ./drizzle` :

```dockerfile
COPY --from=certs /global-bundle.pem ./certs/global-bundle.pem
```

- [ ] **Step 8: Ajouter les jobs CI**

Dans `.github/workflows/ci.yml`, ajouter `npm run build` au job `app-quality` après `npm ci`.

Ajouter deux jobs :

```yaml
  db:
    name: Database
    runs-on: ubuntu-latest
    timeout-minutes: 10

    services:
      postgres:
        image: postgres:17
        env:
          POSTGRES_USER: postgres
          POSTGRES_PASSWORD: postgres
          POSTGRES_DB: app_test
        ports:
          - 5432:5432
        options: >-
          --health-cmd "pg_isready -U postgres"
          --health-interval 5s
          --health-timeout 5s
          --health-retries 10

    env:
      DATABASE_URL: postgres://postgres:postgres@localhost:5432/app_test
      DB_SSL: "false"
      ENSURE_APP_ROLE: "false"

    steps:
      - name: Checkout source
        uses: actions/checkout@v7

      - name: Set up Node.js
        uses: actions/setup-node@v7
        with:
          node-version: 24
          cache: npm

      - name: Install dependencies
        run: npm ci

      - name: Build
        run: npm run build

      - name: Apply migrations
        run: npm run db:migrate

      - name: Run database tests
        run: npm run test:db

  db-schema-drift:
    name: Database schema drift
    runs-on: ubuntu-latest
    timeout-minutes: 10

    steps:
      - name: Checkout source
        uses: actions/checkout@v7

      - name: Set up Node.js
        uses: actions/setup-node@v7
        with:
          node-version: 24
          cache: npm

      - name: Install dependencies
        run: npm ci

      - name: Check generated migrations
        run: |
          npm run db:generate
          test -z "$(git status --porcelain drizzle/)"
```

Mettre à jour `scripts/protect-main.sh` : ajouter `"Database"` et
`"Database schema drift"` à la liste `contexts` des checks requis, à côté de
`"Terraform plan (dev)"`. Ces deux jobs sont bloquants et doivent protéger
`main` comme le reste de la CI.

Vérifier :

```bash
grep -Fq '"Database"' scripts/protect-main.sh
grep -Fq '"Database schema drift"' scripts/protect-main.sh
```

Expected: les deux commandes passent.

- [ ] **Step 9: Créer `compose.yaml` et lancer les tests locaux**

Créer `compose.yaml` :

```yaml
services:
  db:
    image: postgres:17
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: postgres
      POSTGRES_DB: app
    ports:
      - "5433:5432"
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d app"]
      interval: 5s
      timeout: 5s
      retries: 10
    volumes:
      - db-data:/var/lib/postgresql/data

volumes:
  db-data:
```

Puis :

```bash
npm run build
docker compose -f compose.yaml up -d --wait db
DATABASE_URL=postgres://postgres:postgres@localhost:5433/app \
  DB_SSL=false ENSURE_APP_ROLE=false npm run db:migrate
DATABASE_URL=postgres://postgres:postgres@localhost:5433/app npm run test:db
docker compose -f compose.yaml down -v
```

Expected: migration appliquée, tests DB passent.

- [ ] **Step 10: Lancer lint, build, tests unitaires**

Run: `npm run lint`
Expected: aucune sortie.

Run: `npm run build`
Expected: succès.

Run: `npm test`
Expected: 15 tests passent.

- [ ] **Step 11: Commiter**

```bash
git add src test Dockerfile .github/workflows/ci.yml scripts/protect-main.sh package.json package-lock.json
git commit -m "Connect the API to Aurora with IAM auth and migrations"
```

---

### Task 4: Aurora PostgreSQL dans Terraform

**Files :**
- Create : `infra/modules/app/db.tf`
- Modify : `infra/modules/app/variables.tf`
- Modify : `infra/modules/app/outputs.tf`
- Modify : `infra/live/dev/main.tf`
- Modify : `infra/live/prod/main.tf`
- Modify : `infra/live/dev/outputs.tf`
- Modify : `infra/live/prod/outputs.tf`

**Interfaces :**
- Consumes : `aws_subnet.private`, `aws_security_group.ecs_tasks`, `local.name_prefix`, `local.tags`, `data.aws_availability_zones.available`.
- Produces :
  - outputs `db_cluster_identifier`, `db_cluster_endpoint`, `db_reader_endpoint`, `db_port`, `db_name`, `db_master_secret_arn`, `db_security_group_id`, `db_resource_id`.
  - variables `db_engine_version`, `db_min_acu`, `db_max_acu`, `db_instance_count`, `db_backup_retention_days`, `db_deletion_protection`, `db_skip_final_snapshot`, `db_name`, `db_master_username`, `db_app_username`, `db_port`.
  - resources `aws_db_subnet_group.db`, `aws_security_group.db`, `aws_rds_cluster_parameter_group.db`, `aws_rds_cluster.db`, `aws_rds_cluster_instance.db`.

- [ ] **Step 1: Déterminer la version Aurora disponible**

```bash
export AWS_PROFILE=dev-admin
aws rds describe-db-engine-versions --engine aurora-postgresql \
  --query 'DBEngineVersions[?starts_with(EngineVersion,`17.`)].EngineVersion' \
  --output text | tr '\t' '\n' | sort -V | tail -1
```

Expected: une version `17.x` (par exemple `17.11`). Utiliser cette valeur comme défaut de `db_engine_version`. La requête reste la source de vérité. La version est épinglée : `auto_minor_version_upgrade = false` sur les instances, et une montée est un changement explicite de `db_engine_version`, revu, appliqué avec Terraform puis vérifié via `/ready`.

- [ ] **Step 2: Ajouter les variables**

Dans `infra/modules/app/variables.tf`, après `ecr_force_delete` :

```hcl
variable "db_engine_version" {
  description = "Aurora PostgreSQL engine version"
  type        = string
  default     = "17.11"
}

variable "db_min_acu" {
  description = "Minimum Aurora Serverless v2 capacity in ACUs"
  type        = number
  default     = 0.5
}

variable "db_max_acu" {
  description = "Maximum Aurora Serverless v2 capacity in ACUs"
  type        = number
  default     = 2
}

variable "db_instance_count" {
  description = "Number of Aurora instances (1 = writer only, 2 = writer + reader)"
  type        = number
  default     = 1

  validation {
    condition     = contains([1, 2], var.db_instance_count)
    error_message = "db_instance_count must be 1 or 2."
  }
}

variable "db_backup_retention_days" {
  description = "Aurora automated backup retention in days"
  type        = number
  default     = 7
}

variable "db_deletion_protection" {
  description = "Enable Aurora cluster deletion protection"
  type        = bool
  default     = false
}

variable "db_skip_final_snapshot" {
  description = "Skip the final snapshot when the cluster is deleted"
  type        = bool
  default     = true
}

variable "db_name" {
  description = "Application database name"
  type        = string
  default     = "app"
}

variable "db_master_username" {
  description = "Aurora master username"
  type        = string
  default     = "appadmin"
}

variable "db_app_username" {
  description = "Application database role using IAM authentication"
  type        = string
  default     = "app"
}

variable "db_port" {
  description = "Aurora PostgreSQL port"
  type        = number
  default     = 5432
}
```

- [ ] **Step 3: Créer les ressources DB**

Créer `infra/modules/app/db.tf` avec les ressources suivantes (HCL complet pour les blocs non évidents) :

```hcl
resource "aws_db_subnet_group" "db" {
  name       = "${local.name_prefix}-db"
  subnet_ids = aws_subnet.private[*].id

  tags = merge(local.tags, { Name = "${local.name_prefix}-db" })
}

resource "aws_security_group" "db" {
  name        = "${local.name_prefix}-db-sg"
  description = "Aurora PostgreSQL: reachable only from the proxy and migration tasks"
  vpc_id      = aws_vpc.main.id

  tags = merge(local.tags, { Name = "${local.name_prefix}-db-sg" })
}

resource "aws_rds_cluster_parameter_group" "db" {
  name   = "${local.name_prefix}-db"
  family = "aurora-postgresql17"

  parameter {
    name         = "rds.force_ssl"
    value        = "1"
    apply_method = "pending-reboot"
  }

  tags = merge(local.tags, { Name = "${local.name_prefix}-db" })
}

resource "aws_rds_cluster" "db" {
  cluster_identifier              = local.name_prefix
  engine                          = "aurora-postgresql"
  engine_mode                     = "provisioned"
  engine_version                  = var.db_engine_version
  database_name                   = var.db_name
  master_username                 = var.db_master_username
  manage_master_user_password     = true
  db_subnet_group_name            = aws_db_subnet_group.db.name
  vpc_security_group_ids          = [aws_security_group.db.id]
  db_cluster_parameter_group_name = aws_rds_cluster_parameter_group.db.name
  port                            = var.db_port

  storage_encrypted          = true
  backup_retention_period    = var.db_backup_retention_days
  copy_tags_to_snapshot      = true
  deletion_protection        = var.db_deletion_protection
  skip_final_snapshot        = var.db_skip_final_snapshot
  final_snapshot_identifier  = var.db_skip_final_snapshot ? null : "${local.name_prefix}-final"
  preferred_backup_window    = "02:00-03:00"
  preferred_maintenance_window = "sun:03:00-sun:04:00"

  enabled_cloudwatch_logs_exports       = ["postgresql"]
  iam_database_authentication_enabled   = true
  apply_immediately                     = false

  serverlessv2_scaling_configuration {
    min_capacity = var.db_min_acu
    max_capacity = var.db_max_acu
  }

  tags = merge(local.tags, { Name = local.name_prefix })
}

resource "aws_rds_cluster_instance" "db" {
  count = var.db_instance_count

  identifier         = "${local.name_prefix}-${count.index + 1}"
  cluster_identifier = aws_rds_cluster.db.id
  instance_class     = "db.serverless"
  engine             = aws_rds_cluster.db.engine
  engine_version     = aws_rds_cluster.db.engine_version
  promotion_tier     = count.index
  availability_zone  = data.aws_availability_zones.available.names[count.index % 2]

  performance_insights_enabled          = true
  performance_insights_retention_period = 7
  auto_minor_version_upgrade            = false
  publicly_accessible                   = false

  tags = merge(local.tags, { Name = "${local.name_prefix}-${count.index + 1}" })
}
```

- [ ] **Step 4: Ajouter les outputs**

Dans `infra/modules/app/outputs.tf` :

```hcl
output "db_cluster_identifier" {
  value = aws_rds_cluster.db.cluster_identifier
}

output "db_cluster_endpoint" {
  value = aws_rds_cluster.db.endpoint
}

output "db_reader_endpoint" {
  value = aws_rds_cluster.db.reader_endpoint
}

output "db_port" {
  value = aws_rds_cluster.db.port
}

output "db_name" {
  value = aws_rds_cluster.db.database_name
}

output "db_master_secret_arn" {
  value = aws_rds_cluster.db.master_user_secret[0].secret_arn
}

output "db_security_group_id" {
  value = aws_security_group.db.id
}

output "db_resource_id" {
  value = aws_rds_cluster.db.cluster_resource_id
}
```

- [ ] **Step 5: Câbler les racines live**

Dans `infra/live/dev/main.tf` :

```hcl
  db_instance_count       = 1
  db_min_acu              = 0.5
  db_max_acu              = 2
  db_deletion_protection  = false
  db_skip_final_snapshot  = true
```

Dans `infra/live/prod/main.tf` :

```hcl
  db_instance_count       = 2
  db_min_acu              = 0.5
  db_max_acu              = 4
  db_deletion_protection  = false
  db_skip_final_snapshot  = true
```

Dans les deux `outputs.tf` live :

```hcl
output "db_cluster_identifier" {
  value = module.app.db_cluster_identifier
}

output "db_cluster_endpoint" {
  value = module.app.db_cluster_endpoint
}

output "db_reader_endpoint" {
  value = module.app.db_reader_endpoint
}

output "db_master_secret_arn" {
  value = module.app.db_master_secret_arn
}
```

- [ ] **Step 6: Formater et valider**

Run: `terraform fmt -recursive infra`
Expected: aucune erreur.

```bash
for dir in infra/bootstrap infra/live/dev infra/live/prod; do
  (cd "$dir" && terraform init -backend=false -input=false -no-color >/dev/null && terraform validate -no-color)
done
```

Expected: `Success! The configuration is valid.` trois fois.

- [ ] **Step 7: Commiter**

```bash
git add infra/modules/app/db.tf infra/modules/app/variables.tf infra/modules/app/outputs.tf \
  infra/live/dev/main.tf infra/live/prod/main.tf infra/live/dev/outputs.tf infra/live/prod/outputs.tf
git commit -m "Add Aurora PostgreSQL Serverless v2"
```

---

### Task 5: RDS Proxy et chaîne IAM/security groups

**Files :**
- Modify : `infra/modules/app/db.tf`
- Modify : `infra/modules/app/iam.tf`
- Modify : `infra/modules/app/outputs.tf`

**Interfaces :**
- Consumes : `aws_rds_cluster.db`, `aws_security_group.ecs_tasks`, `aws_subnet.private`, `local.partition/region/account_id`.
- Produces :
  - `aws_db_proxy.db`, `aws_db_proxy_default_target_group.db`, `aws_db_proxy_target.db`
  - `aws_security_group.db_proxy`, `aws_security_group.db_migrate`
  - `aws_iam_role.db_proxy` + policy
  - `aws_iam_role_policy.app_db_connect`
  - output `db_proxy_endpoint`.

- [ ] **Step 1: Ajouter les security groups et règles**

Dans `db.tf` :

```hcl
resource "aws_security_group" "db_proxy" {
  name        = "${local.name_prefix}-db-proxy-sg"
  description = "RDS Proxy: app tasks in, Aurora out"
  vpc_id      = aws_vpc.main.id

  tags = merge(local.tags, { Name = "${local.name_prefix}-db-proxy-sg" })
}

resource "aws_security_group" "db_migrate" {
  name        = "${local.name_prefix}-db-migrate-sg"
  description = "Database migration task: direct Aurora access and Secrets Manager"
  vpc_id      = aws_vpc.main.id

  tags = merge(local.tags, { Name = "${local.name_prefix}-db-migrate-sg" })
}

resource "aws_vpc_security_group_ingress_rule" "db_from_proxy" {
  security_group_id            = aws_security_group.db.id
  description                  = "PostgreSQL from RDS Proxy"
  referenced_security_group_id = aws_security_group.db_proxy.id
  from_port                    = var.db_port
  to_port                      = var.db_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "db_from_migrate" {
  security_group_id            = aws_security_group.db.id
  description                  = "PostgreSQL from the migration task"
  referenced_security_group_id = aws_security_group.db_migrate.id
  from_port                    = var.db_port
  to_port                      = var.db_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "proxy_from_app" {
  security_group_id            = aws_security_group.db_proxy.id
  description                  = "PostgreSQL from application tasks"
  referenced_security_group_id = aws_security_group.ecs_tasks.id
  from_port                    = var.db_port
  to_port                      = var.db_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "app_to_proxy" {
  security_group_id            = aws_security_group.ecs_tasks.id
  description                  = "PostgreSQL to RDS Proxy"
  referenced_security_group_id = aws_security_group.db_proxy.id
  from_port                    = var.db_port
  to_port                      = var.db_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "proxy_to_db" {
  security_group_id            = aws_security_group.db_proxy.id
  description                  = "PostgreSQL to Aurora"
  referenced_security_group_id = aws_security_group.db.id
  from_port                    = var.db_port
  to_port                      = var.db_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "migrate_to_db" {
  security_group_id            = aws_security_group.db_migrate.id
  description                  = "PostgreSQL to Aurora"
  referenced_security_group_id = aws_security_group.db.id
  from_port                    = var.db_port
  to_port                      = var.db_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "migrate_https" {
  security_group_id = aws_security_group.db_migrate.id
  description       = "HTTPS to Secrets Manager"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "migrate_dns_udp" {
  security_group_id = aws_security_group.db_migrate.id
  description       = "DNS"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 53
  to_port           = 53
  ip_protocol       = "udp"
}

resource "aws_vpc_security_group_egress_rule" "migrate_dns_tcp" {
  security_group_id = aws_security_group.db_migrate.id
  description       = "DNS over TCP"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 53
  to_port           = 53
  ip_protocol       = "tcp"
}
```

- [ ] **Step 2: Ajouter le rôle et le proxy**

Toujours dans `db.tf` :

```hcl
resource "aws_iam_role" "db_proxy" {
  name = "${local.name_prefix}-db-proxy"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "rds.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })

  tags = local.tags
}

resource "aws_iam_role_policy" "db_proxy" {
  name = "connect"
  role = aws_iam_role.db_proxy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "rds-db:connect"
      Resource = "arn:${local.partition}:rds-db:${local.region}:${local.account_id}:dbuser:${aws_rds_cluster.db.cluster_resource_id}/${var.db_app_username}"
    }]
  })
}

resource "aws_db_proxy" "db" {
  name                   = local.name_prefix
  engine_family          = "POSTGRESQL"
  role_arn               = aws_iam_role.db_proxy.arn
  default_auth_scheme    = "IAM_AUTH"
  require_tls            = true
  idle_client_timeout    = 1800
  debug_logging          = false
  vpc_subnet_ids         = aws_subnet.private[*].id
  vpc_security_group_ids = [aws_security_group.db_proxy.id]

  tags = merge(local.tags, { Name = local.name_prefix })
}

resource "aws_db_proxy_default_target_group" "db" {
  db_proxy_name = aws_db_proxy.db.name

  connection_pool_config {
    max_connections_percent      = 100
    max_idle_connections_percent = 50
    connection_borrow_timeout    = 120
  }
}

resource "aws_db_proxy_target" "db" {
  db_proxy_name         = aws_db_proxy.db.name
  target_group_name     = aws_db_proxy_default_target_group.db.name
  db_cluster_identifier = aws_rds_cluster.db.cluster_identifier
}
```

- [ ] **Step 3: Ajouter la policy du task role applicatif**

Dans `iam.tf`, après le rôle `task` :

```hcl
resource "aws_iam_role_policy" "app_db_connect" {
  name = "aurora-iam"
  role = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "rds-db:connect"
      Resource = "arn:${local.partition}:rds-db:${local.region}:${local.account_id}:dbuser:${element(split(":", aws_db_proxy.db.arn), 6)}/${var.db_app_username}"
    }]
  })
}
```

- [ ] **Step 4: Ajouter les outputs**

```hcl
output "db_proxy_endpoint" {
  value = aws_db_proxy.db.endpoint
}
```

- [ ] **Step 5: Formater et valider**

Run: `terraform fmt -recursive infra`
Expected: aucune erreur.

Run: `terraform validate` dans `infra/live/dev` et `infra/live/prod` avec `-backend=false`.
Expected: `Success! The configuration is valid.` deux fois.

- [ ] **Step 6: Commiter**

```bash
git add infra/modules/app/db.tf infra/modules/app/iam.tf infra/modules/app/outputs.tf
git commit -m "Add RDS Proxy with end-to-end IAM authentication"
```

---

### Task 5b: Observabilité Aurora et proxy

**Files :**
- Modify : `infra/modules/app/db.tf`

**Interfaces :**
- Consumes : `aws_rds_cluster.db`, `aws_db_proxy.db`, `aws_sns_topic.alarms`.
- Produces : alarmes Aurora et proxy, dashboard DB.

- [ ] **Step 1: Ajouter les alarmes**

Les alarmes CPU, ACU et connexions couvrent chaque instance : le rôle writer
change au failover, donc les noms référencent l'instance par son index. Les
connexions proxy sont sur 60 secondes, le borrow latency sur 300 secondes.

Dans `db.tf` :

```hcl
locals {
  db_instance_alarm_definitions = {
    cpu = {
      metric     = "CPUUtilization"
      threshold  = 80
      comparison = "GreaterThanThreshold"
    }
    acu = {
      metric     = "ACUUtilization"
      threshold  = 80
      comparison = "GreaterThanThreshold"
    }
    connections = {
      metric     = "DatabaseConnections"
      threshold  = 80
      comparison = "GreaterThanThreshold"
    }
  }

  # The writer role moves on failover, so the alarms name the instance by index
  # instead of claiming a role that changes.
  db_instance_alarms = merge([
    for instance in aws_rds_cluster_instance.db : {
      for alarm_key, alarm in local.db_instance_alarm_definitions :
      "${instance.identifier}-${alarm_key}" => merge(alarm, {
        instance_identifier = instance.identifier
      })
    }
  ]...)

  db_cluster_alarms = {
    volume_bytes_used = {
      metric     = "VolumeBytesUsed"
      threshold  = 100 * 1024 * 1024 * 1024
      comparison = "GreaterThanThreshold"
    }
  }

  proxy_alarms = {
    client_connections = {
      metric     = "ClientConnections"
      threshold  = 80
      comparison = "GreaterThanThreshold"
      statistic  = "Sum"
      period     = 60
    }
    database_connections = {
      metric     = "DatabaseConnections"
      threshold  = 80
      comparison = "GreaterThanThreshold"
      statistic  = "Sum"
      period     = 60
    }
    borrow_latency = {
      metric = "DatabaseConnectionsBorrowLatency"
      # 1 second, in microseconds
      threshold  = 1000000
      comparison = "GreaterThanThreshold"
      statistic  = "Average"
      period     = 300
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "db_instance" {
  for_each = local.db_instance_alarms

  alarm_name          = each.key
  namespace           = "AWS/RDS"
  metric_name         = each.value.metric
  dimensions          = { DBInstanceIdentifier = each.value.instance_identifier }
  comparison_operator = each.value.comparison
  threshold           = each.value.threshold
  evaluation_periods  = 2
  period              = 300
  statistic           = "Average"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  tags = local.tags
}

resource "aws_cloudwatch_metric_alarm" "db_cluster" {
  for_each = local.db_cluster_alarms

  alarm_name          = "${local.name_prefix}-db-${each.key}"
  namespace           = "AWS/RDS"
  metric_name         = each.value.metric
  dimensions          = { DBClusterIdentifier = aws_rds_cluster.db.cluster_identifier }
  comparison_operator = each.value.comparison
  threshold           = each.value.threshold
  evaluation_periods  = 2
  period              = 300
  statistic           = "Average"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  tags = local.tags
}

resource "aws_cloudwatch_metric_alarm" "db_proxy" {
  for_each = local.proxy_alarms

  alarm_name          = "${local.name_prefix}-db-proxy-${each.key}"
  namespace           = "AWS/RDS"
  metric_name         = each.value.metric
  dimensions          = { ProxyName = aws_db_proxy.db.name }
  comparison_operator = each.value.comparison
  threshold           = each.value.threshold
  evaluation_periods  = 2
  period              = each.value.period
  statistic           = each.value.statistic
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  tags = local.tags
}
```

- [ ] **Step 2: Ajouter le dashboard DB**

```hcl
resource "aws_cloudwatch_dashboard" "db" {
  dashboard_name = "${local.name_prefix}-db"

  dashboard_body = jsonencode({
    widgets = [
      {
        type   = "metric"
        x      = 0
        y      = 0
        width  = 12
        height = 6
        properties = {
          title  = "Aurora CPU"
          region = local.region
          period = 300
          stat   = "Average"
          metrics = concat(
            [
              ["AWS/RDS", "CPUUtilization", "DBClusterIdentifier", aws_rds_cluster.db.cluster_identifier],
            ],
            [
              for instance in aws_rds_cluster_instance.db : [
                "AWS/RDS", "CPUUtilization", "DBInstanceIdentifier", instance.identifier,
              ]
            ],
          )
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 0
        width  = 12
        height = 6
        properties = {
          title  = "Aurora capacity and ACU utilization"
          region = local.region
          period = 300
          stat   = "Average"
          metrics = concat(
            [
              ["AWS/RDS", "ServerlessDatabaseCapacity", "DBClusterIdentifier", aws_rds_cluster.db.cluster_identifier],
            ],
            [
              for instance in aws_rds_cluster_instance.db : [
                "AWS/RDS", "ACUUtilization", "DBInstanceIdentifier", instance.identifier,
              ]
            ],
          )
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 6
        width  = 12
        height = 6
        properties = {
          title  = "Connections"
          region = local.region
          period = 300
          stat   = "Average"
          metrics = concat(
            [
              ["AWS/RDS", "DatabaseConnections", "DBClusterIdentifier", aws_rds_cluster.db.cluster_identifier],
            ],
            [
              for instance in aws_rds_cluster_instance.db : [
                "AWS/RDS", "DatabaseConnections", "DBInstanceIdentifier", instance.identifier,
              ]
            ],
            [
              ["AWS/RDS", "ClientConnections", "ProxyName", aws_db_proxy.db.name, { stat = "Sum", period = 60 }],
              ["AWS/RDS", "DatabaseConnections", "ProxyName", aws_db_proxy.db.name, { stat = "Sum", period = 60 }],
            ],
          )
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 6
        width  = 12
        height = 6
        properties = {
          title  = "Proxy borrow latency"
          region = local.region
          period = 300
          stat   = "Average"
          metrics = [
            ["AWS/RDS", "DatabaseConnectionsBorrowLatency", "ProxyName", aws_db_proxy.db.name],
          ]
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 12
        width  = 24
        height = 6
        properties = {
          title  = "Aurora storage used"
          region = local.region
          period = 300
          stat   = "Average"
          metrics = [
            ["AWS/RDS", "VolumeBytesUsed", "DBClusterIdentifier", aws_rds_cluster.db.cluster_identifier],
          ]
        }
      },
    ]
  })
}
```

- [ ] **Step 3: Formater et valider**

Run: `terraform fmt -recursive infra`
Expected: aucune erreur.

Run: `terraform validate` dans dev et prod.
Expected: succès.

- [ ] **Step 4: Commiter**

```bash
git add infra/modules/app/db.tf
git commit -m "Add Aurora and RDS Proxy observability"
```

---

### Task 6: Task definitions ECS et migration

**Files :**
- Modify : `infra/modules/app/ecs.tf`
- Modify : `infra/modules/app/db.tf`
- Modify : `infra/modules/app/iam.tf`
- Modify : `infra/modules/app/outputs.tf`

**Interfaces :**
- Consumes : proxy endpoint, master secret ARN, migration security group, app image.
- Produces :
  - app task definition avec env DB
  - `aws_ecs_task_definition.migrate`
  - rôles `migrate_execution`, `migrate_task`
  - outputs `db_migration_task_definition_family`, `db_migration_security_group_id`, `db_migration_log_group`.

- [ ] **Step 1: Ajouter les env DB à la task definition applicative**

Dans `ecs.tf`, dans `environment` de `aws_ecs_task_definition.app`, après `PORT` :

```hcl
        {
          name  = "AWS_REGION"
          value = local.region
        },
        {
          name  = "DB_HOST"
          value = aws_db_proxy.db.endpoint
        },
        {
          name  = "DB_PORT"
          value = tostring(var.db_port)
        },
        {
          name  = "DB_NAME"
          value = var.db_name
        },
        {
          name  = "DB_USER"
          value = var.db_app_username
        },
        {
          name  = "DB_IAM_AUTH"
          value = "true"
        },
        {
          name  = "DB_SSL"
          value = "true"
        },
```

- [ ] **Step 2: Créer les rôles et le log group de migration**

Dans `db.tf` :

```hcl
resource "aws_cloudwatch_log_group" "migrate" {
  name              = "/ecs/${local.name_prefix}-migrate"
  retention_in_days = var.log_retention_days

  tags = merge(local.tags, { Name = "${local.name_prefix}-migrate" })
}

resource "aws_iam_role" "migrate_execution" {
  name = "${local.name_prefix}-migrate-execution"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })

  tags = local.tags
}

resource "aws_iam_role_policy_attachment" "migrate_execution_managed" {
  role       = aws_iam_role.migrate_execution.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "migrate_execution_secret" {
  name = "master-secret"
  role = aws_iam_role.migrate_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = aws_rds_cluster.db.master_user_secret[0].secret_arn
    }]
  })
}

resource "aws_iam_role" "migrate_task" {
  name = "${local.name_prefix}-migrate-task"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })

  tags = local.tags
}
```

- [ ] **Step 3: Créer la task definition de migration**

Dans `db.tf` :

```hcl
resource "aws_ecs_task_definition" "migrate" {
  family                   = "${local.name_prefix}-migrate"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.migrate_execution.arn
  task_role_arn            = aws_iam_role.migrate_task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }

  container_definitions = jsonencode([
    {
      name      = "migrate"
      image     = "${aws_ecr_repository.app.repository_url}:${var.image_tag}"
      essential = true
      command   = ["node", "dist/db/migrate.js"]

      environment = [
        { name = "MIGRATION_DB_HOST", value = aws_rds_cluster.db.endpoint },
        { name = "MIGRATION_DB_PORT", value = tostring(var.db_port) },
        { name = "DB_NAME", value = var.db_name },
        { name = "APP_DB_USER", value = var.db_app_username },
        { name = "ENSURE_APP_ROLE", value = "true" },
        { name = "DB_SSL", value = "true" },
        { name = "DB_CA_PATH", value = "/app/certs/global-bundle.pem" },
      ]

      secrets = [
        {
          name      = "MIGRATION_DB_USER"
          valueFrom = "${aws_rds_cluster.db.master_user_secret[0].secret_arn}:username::"
        },
        {
          name      = "MIGRATION_DB_PASSWORD"
          valueFrom = "${aws_rds_cluster.db.master_user_secret[0].secret_arn}:password::"
        },
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.migrate.name
          "awslogs-region"        = local.region
          "awslogs-stream-prefix" = "migrate"
        }
      }

      stopTimeout = 120
    }
  ])

  tags = merge(local.tags, { Name = "${local.name_prefix}-migrate" })
}
```

- [ ] **Step 4: Ajouter les outputs**

```hcl
output "db_migration_task_definition_family" {
  value = aws_ecs_task_definition.migrate.family
}

output "db_migration_security_group_id" {
  value = aws_security_group.db_migrate.id
}

output "db_migration_log_group" {
  value = aws_cloudwatch_log_group.migrate.name
}
```

- [ ] **Step 5: Mettre à jour les outputs live**

Dans `infra/live/dev/outputs.tf` et `prod/outputs.tf` :

```hcl
output "db_migration_task_definition_family" {
  value = module.app.db_migration_task_definition_family
}

output "db_migration_security_group_id" {
  value = module.app.db_migration_security_group_id
  sensitive = false
}
```

- [ ] **Step 6: Formater et valider**

Run: `terraform fmt -recursive infra`
Expected: aucune erreur.

Run: `terraform validate` dans dev et prod.
Expected: succès.

- [ ] **Step 7: Commiter**

```bash
git add infra/modules/app/ecs.tf infra/modules/app/db.tf infra/modules/app/iam.tf \
  infra/modules/app/outputs.tf infra/live/dev/outputs.tf infra/live/prod/outputs.tf
git commit -m "Add the database migration task definition"
```

---

### Task 7: Permissions IAM des rôles GitHub

**Files :**
- Modify : `infra/modules/app/iam.tf`

**Interfaces :**
- Consumes : rôles `db_proxy`, `migrate_execution`, `migrate_task`, log group `migrate`.
- Produces : rôles `gha-plan` et `gha-terraform` capables de gérer Aurora/RDS Proxy, rôle `gha-app` capable de lancer la migration.

- [ ] **Step 1: Étendre la liste read-only partagée**

Dans `locals.read_only_describe_actions`, ajouter :

```hcl
    "kms:DescribeKey",
    "kms:ListAliases",
    "rds:Describe*",
    "rds:ListTagsForResource",
    "secretsmanager:DescribeSecret",
```

- [ ] **Step 2: Étendre les actions de gestion Terraform**

Dans le statement `ManageRegionalResources` de `aws_iam_role_policy.gha_terraform`, ajouter :

```hcl
          "rds:AddTagsToResource",
          "rds:CreateDBCluster",
          "rds:CreateDBClusterParameterGroup",
          "rds:CreateDBInstance",
          "rds:CreateDBProxy",
          "rds:CreateDBSubnetGroup",
          "rds:DeleteDBCluster",
          "rds:DeleteDBClusterParameterGroup",
          "rds:DeleteDBInstance",
          "rds:DeleteDBProxy",
          "rds:DeleteDBSubnetGroup",
          "rds:DeregisterDBProxyTargets",
          "rds:ModifyDBCluster",
          "rds:ModifyDBClusterParameterGroup",
          "rds:ModifyDBInstance",
          "rds:ModifyDBProxy",
          "rds:ModifyDBProxyTargetGroup",
          "rds:ModifyDBSubnetGroup",
          "rds:RegisterDBProxyTargets",
          "rds:RemoveTagsFromResource",
```

Ajouter un statement dédié avant `ManageIamRoles` :

```hcl
      {
        Sid      = "PassDbProxyRole"
        Effect   = "Allow"
        Action   = "iam:PassRole"
        Resource = aws_iam_role.db_proxy.arn

        Condition = {
          StringEquals = {
            "iam:PassedToService" = "rds.amazonaws.com"
          }
        }
      },
```

Puis ajouter un statement `ManageRdsMasterSecret` après `PassDbProxyRole`, pour que le
apply puisse créer et taguer le secret maître généré par RDS
(`manage_master_user_password = true`) :

```hcl
      {
        Sid    = "ManageRdsMasterSecret"
        Effect = "Allow"
        Action = [
          "secretsmanager:CreateSecret",
          "secretsmanager:TagResource",
        ]
        Resource = "arn:${local.partition}:secretsmanager:${local.region}:${local.account_id}:secret:rds!*"

        Condition = {
          StringEquals = {
            "aws:RequestedRegion" = local.region
          }
        }
      },
```

- [ ] **Step 3: Étendre le rôle `gha_app`**

Dans le statement `TaskDefinition`, remplacer `Resource` par :

```hcl
        Resource = [
          "arn:${local.partition}:ecs:${local.region}:${local.account_id}:task-definition/${local.name_prefix}:*",
          "arn:${local.partition}:ecs:${local.region}:${local.account_id}:task-definition/${local.name_prefix}-migrate:*",
        ]
```

Dans `PassTaskRoles`, ajouter les rôles de migration :

```hcl
        Resource = [
          aws_iam_role.execution.arn,
          aws_iam_role.task.arn,
          aws_iam_role.migrate_execution.arn,
          aws_iam_role.migrate_task.arn,
        ]
```

Ajouter un statement `RunMigrationTask` après `Service` :

```hcl
      {
        Sid    = "RunMigrationTask"
        Effect = "Allow"
        Action = ["ecs:RunTask"]
        Resource = [
          aws_ecs_cluster.main.arn,
          "arn:${local.partition}:ecs:${local.region}:${local.account_id}:task-definition/${local.name_prefix}-migrate:*",
        ]
      },
```

Puis ajouter un statement `DescribeRunTaskNetwork` après `RunMigrationTask`, pour que
le rôle puisse valider les subnets et le security group de la tâche de migration :

```hcl
      {
        Sid      = "DescribeRunTaskNetwork"
        Effect   = "Allow"
        Action   = [
          "ec2:DescribeNetworkInterfaces",
          "ec2:DescribeSecurityGroups",
          "ec2:DescribeSubnets",
        ]
        Resource = "*"
      },
```

Dans `ReadLogs`, ajouter le log group de migration :

```hcl
        Resource = [
          aws_cloudwatch_log_group.app.arn,
          "${aws_cloudwatch_log_group.app.arn}:*",
          aws_cloudwatch_log_group.migrate.arn,
          "${aws_cloudwatch_log_group.migrate.arn}:*",
        ]
```

- [ ] **Step 4: Formater et valider**

Run: `terraform fmt -recursive infra`
Expected: aucune erreur.

Run: `terraform validate` dans dev et prod.
Expected: succès.

- [ ] **Step 5: Commiter**

```bash
git add infra/modules/app/iam.tf
git commit -m "Grant the CI roles the Aurora and migration permissions"
```

---

### Task 8: Migration dans le workflow de déploiement

**Files :**
- Modify : `.github/workflows/deploy-env.yml`
- Modify : `scripts/setup-github-env.sh`

**Interfaces :**
- Consumes : outputs `db_migration_task_definition_family`, `db_migration_security_group_id` ; variables GitHub `DB_MIGRATION_TASK_DEFINITION`, `DB_MIGRATION_SECURITY_GROUP`.
- Produces : migration appliquée avant le rollout, dans dev et prod.

- [ ] **Step 1: Ajouter les variables d'environnement au job**

Dans `deploy-env.yml`, `jobs.deploy.env`, après `CONTAINER_PORT` :

```yaml
      ECR_REPOSITORY: ${{ vars.ECR_REPOSITORY }}
      DB_MIGRATION_TASK_DEFINITION: ${{ vars.DB_MIGRATION_TASK_DEFINITION }}
      DB_MIGRATION_SECURITY_GROUP: ${{ vars.DB_MIGRATION_SECURITY_GROUP }}
```

Remplacer `timeout-minutes: 40` par `timeout-minutes: 50`.

- [ ] **Step 2: Ajouter les étapes de migration**

Dans `jobs.deploy.steps`, après `Configure AWS credentials (application)` et avant `Download the current task definition`, insérer :

```yaml
      - name: Download the migration task definition
        run: |
          set -euo pipefail

          : "${DB_MIGRATION_TASK_DEFINITION:?run scripts/setup-github-env.sh for this environment}"
          : "${DB_MIGRATION_SECURITY_GROUP:?run scripts/setup-github-env.sh for this environment}"

          aws ecs describe-task-definition \
            --task-definition "$DB_MIGRATION_TASK_DEFINITION" \
            --query taskDefinition \
            --output json > migration-task-definition.json

      - name: Render the new image into the migration task definition
        id: render-migration
        uses: aws-actions/amazon-ecs-render-task-definition@v1
        with:
          task-definition: migration-task-definition.json
          container-name: migrate
          image: ${{ steps.image.outputs.ref }}@${{ steps.platform.outputs.digest }}

      - name: Apply the database migrations
        env:
          RENDERED: ${{ steps.render-migration.outputs.task-definition }}
        run: |
          set -euo pipefail

          jq 'del(
            .taskDefinitionArn,
            .revision,
            .status,
            .requiresAttributes,
            .compatibilities,
            .registeredAt,
            .registeredBy,
            .deregisteredAt
          )' "$RENDERED" > register-migration.json

          MIGRATION_TASK_ARN=$(aws ecs register-task-definition \
            --cli-input-json file://register-migration.json \
            --query 'taskDefinition.taskDefinitionArn' \
            --output text)
          echo "Registered ${MIGRATION_TASK_ARN}"

          SUBNETS=$(aws ecs describe-services \
            --cluster "$ECS_CLUSTER" \
            --services "$ECS_SERVICE" \
            --query 'services[0].networkConfiguration.awsvpcConfiguration.subnets' \
            --output text | tr '\t' ',')

          NETWORK_CONFIG="awsvpcConfiguration={subnets=[${SUBNETS}],securityGroups=[${DB_MIGRATION_SECURITY_GROUP}],assignPublicIp=DISABLED}"

          TASK_ARN=$(aws ecs run-task \
            --cluster "$ECS_CLUSTER" \
            --task-definition "$MIGRATION_TASK_ARN" \
            --launch-type FARGATE \
            --network-configuration "$NETWORK_CONFIG" \
            --started-by "github-actions-migrate" \
            --query 'tasks[0].taskArn' \
            --output text)
          echo "Migration task ${TASK_ARN}"

          aws ecs wait tasks-stopped --cluster "$ECS_CLUSTER" --tasks "$TASK_ARN"

          EXIT_CODE=$(aws ecs describe-tasks \
            --cluster "$ECS_CLUSTER" \
            --tasks "$TASK_ARN" \
            --query 'tasks[0].containers[0].exitCode' \
            --output text)
          echo "Migration exit code: ${EXIT_CODE}"

          if [[ "$EXIT_CODE" != "0" ]]; then
            echo "::error::Database migration failed with exit code ${EXIT_CODE}."
            STREAM=$(aws logs describe-log-streams \
              --log-group-name "/ecs/${ECS_CLUSTER}-migrate" \
              --order-by LastEventTime \
              --descending \
              --max-items 1 \
              --query 'logStreams[0].logStreamName' \
              --output text 2>/dev/null || true)
            if [[ -n "$STREAM" && "$STREAM" != "None" ]]; then
              aws logs get-log-events \
                --log-group-name "/ecs/${ECS_CLUSTER}-migrate" \
                --log-stream-name "$STREAM" \
                --limit 100 \
                --query 'events[].message' \
                --output text || true
            fi
            exit 1
          fi

          echo "Database migrations applied."
```

Ensuite, après `Apply the database migrations` et avant `Download the current task definition`, ajouter l'alias bootstrap :

```yaml
      - name: Ensure the bootstrap image tag exists
        run: |
          set -euo pipefail
          if aws ecr describe-images \
            --repository-name "$ECR_REPOSITORY" \
            --image-ids imageTag=bootstrap >/dev/null 2>&1; then
            echo "bootstrap tag already exists"
            exit 0
          fi
          MANIFEST=$(aws ecr batch-get-image \
            --repository-name "$ECR_REPOSITORY" \
            --image-ids imageTag="${{ inputs.image_tag }}" \
            --query 'images[0].imageManifest' \
            --output text)
          if [ -z "$MANIFEST" ] || [ "$MANIFEST" = "None" ]; then
            echo "::error::Unable to read the image manifest for tag ${{ inputs.image_tag }}."
            exit 1
          fi
          aws ecr put-image \
            --repository-name "$ECR_REPOSITORY" \
            --image-tag bootstrap \
            --image-manifest "$MANIFEST" >/dev/null
          echo "bootstrap tag created"
```

L'alias pointe vers la nouvelle image, qui expose `/ready` : le task set blue
initial peut devenir sain après la migration, avant que CodeDeploy ne le
remplace. Il n'est créé que s'il manque, pour respecter l'immutabilité des tags
ECR.

- [ ] **Step 3: Publier les nouvelles variables dans le script**

Dans `scripts/setup-github-env.sh`, ajouter aux locales de `configure_environment_variables` :

```bash
  local migration_task_family migration_sg
```

Après la lecture de `container_port` :

```bash
  migration_task_family="$(jq -r '.db_migration_task_definition_family.value // empty' "$output_file")"
  migration_sg="$(jq -r '.db_migration_security_group_id.value // empty' "$output_file")"
```

Ajouter au tableau `values` :

```bash
    [DB_MIGRATION_TASK_DEFINITION]="$migration_task_family"
    [DB_MIGRATION_SECURITY_GROUP]="$migration_sg"
```

- [ ] **Step 4: Vérifier la structure**

```bash
python3 - <<'PY'
import yaml
from pathlib import Path

wf = yaml.safe_load(Path(".github/workflows/deploy-env.yml").read_text())
steps = wf["jobs"]["deploy"]["steps"]
names = [s.get("name") for s in steps]

apply = names.index("Apply the reviewed Terraform plan")
migration = names.index("Apply the database migrations")
taskdef = names.index("Download the current task definition")
bootstrap = names.index("Ensure the bootstrap image tag exists")
scan = names.index("Scan the image (blocking on fixable HIGH/CRITICAL)")
download = steps[names.index("Download the migration task definition")]
assert apply < migration < bootstrap < taskdef
assert migration < bootstrap < taskdef
assert scan < bootstrap

assert wf["jobs"]["deploy"]["env"]["ECR_REPOSITORY"] == "${{ vars.ECR_REPOSITORY }}"
assert wf["jobs"]["deploy"]["env"]["DB_MIGRATION_TASK_DEFINITION"] == "${{ vars.DB_MIGRATION_TASK_DEFINITION }}"
assert wf["jobs"]["deploy"]["env"]["DB_MIGRATION_SECURITY_GROUP"] == "${{ vars.DB_MIGRATION_SECURITY_GROUP }}"

assert "DB_MIGRATION_TASK_DEFINITION:?" in download["run"]
assert "DB_MIGRATION_SECURITY_GROUP:?" in download["run"]

step = steps[migration]
assert "DB_MIGRATION_SECURITY_GROUP" in step["run"]
assert "tasks-stopped" in step["run"]
assert "exit code" in step["run"].lower()
print("deploy-env migration: ok")
PY

bash -n scripts/setup-github-env.sh
grep -Fq 'DB_MIGRATION_TASK_DEFINITION' scripts/setup-github-env.sh
grep -Fq 'DB_MIGRATION_SECURITY_GROUP' scripts/setup-github-env.sh
echo "setup script: ok"
```

Expected: `deploy-env migration: ok`, puis `setup script: ok`.

- [ ] **Step 5: Vérifier que l'app n'a pas de secret DB**

```bash
grep -n 'secrets' .github/workflows/deploy-env.yml
```

Expected: aucun secret DB dans la task definition applicative ; seul le rendu de la task definition de migration est concerné. Vérifier aussi `infra/modules/app/ecs.tf` : aucun `secrets` dans `aws_ecs_task_definition.app`.

- [ ] **Step 6: Commiter**

```bash
git add .github/workflows/deploy-env.yml scripts/setup-github-env.sh
git commit -m "Run database migrations before the application rollout"
```

---

### Task 9: Documentation, dev local et runbooks

**Files :**
- Create : `compose.yaml`
- Create : `.env.example`
- Modify : `README.md`
- Modify : `docs/ci-cd.md`
- Modify : `infra/README.md`

**Interfaces :**
- Consumes : tout ce qui précède.
- Produces : documentation cohérente et environnement local reproductible.

- [ ] **Step 1: Vérifier `compose.yaml`**

Run: `docker compose config`
Expected: configuration valide, service `db` présent. Le fichier a été créé en Task 3.

- [ ] **Step 2: Créer `.env.example`**

```text
PORT=8080
APP_VERSION=dev
DATABASE_URL=postgres://postgres:postgres@localhost:5433/app
DB_SSL=false
```

- [ ] **Step 3: Mettre à jour `README.md`**

Ajouter ou remplacer les sections :

- API : `GET /health`, `GET /ready`, `GET /`, CRUD `/items`.
- Développement local :
  ```bash
  docker compose up -d --wait db
  cp .env.example .env
  npm ci
  npm run db:migrate:dev
  npm run dev
  curl -s localhost:8080/ready
  curl -s -X POST localhost:8080/items -H 'content-type: application/json' -d '{"name":"first"}'
  ```
- Tests :
  ```bash
  npm test
  DATABASE_URL=postgres://postgres:postgres@localhost:5433/app npm run test:db
  ```
- Migrations :
  ```bash
  npm run db:generate
  npm run db:migrate:dev
  ```
- Rappel : en AWS, l'app utilise IAM auth via RDS Proxy, aucun mot de passe.

- [ ] **Step 4: Mettre à jour `docs/ci-cd.md`**

Ajouter :

- le flux de migration avant le rollout, en dev et en prod ;
- l'auth IAM de bout en bout via RDS Proxy ;
- le health check `/ready` des target groups ALB et `/health` du conteneur ECS ;
- les routes `/ready` et le smoke test DB ;
- le job CI `db` et le drift check Drizzle ;
- la tâche ECS `db-migrate` et le secret master ;
- le runbook de failover en dev ;
- la procédure de destruction du test (proxy, cluster, instances, secrets, sans final snapshot).

- [ ] **Step 5: Mettre à jour `infra/README.md`**

Ajouter :

- les nouvelles variables DB du module ;
- les outputs DB, proxy et migration ;
- le health check `/ready` des target groups ALB et `/health` du conteneur ECS ;
- les ressources Aurora/RDS Proxy et la chaîne de security groups ;
- la séquence de bootstrap : apply → setup script → tag ;
- le failover manuel et la destruction.

- [ ] **Step 6: Vérifier la cohérence**

```bash
grep -Fq 'DB_MIGRATION_TASK_DEFINITION' docs/ci-cd.md
grep -Fq 'rds-db:connect' infra/README.md
grep -Fq 'db:migrate:dev' README.md
git diff --check
```

Expected: les trois `grep` passent ; `git diff --check` sans sortie.

- [ ] **Step 7: Commiter**

```bash
git add compose.yaml .env.example README.md docs/ci-cd.md infra/README.md
git commit -m "Document the Aurora app and local development"
```

---

### Task 10: Validation complète et test de bout en bout

**Files :**
- Aucun fichier attendu ; corriger si une vérification échoue.

**Interfaces :**
- Consumes : toutes les tâches précédentes.
- Produces : une branche verte, puis dev et prod déployés avec migration et CRUD vérifiés.

**Coût :** environ 150-170 $/mois tant que dev et prod tournent. Ne pas lancer les apply sans confirmation explicite.

- [ ] **Step 1: Validation Node**

```bash
npm ci
npm run lint
npm run build
npm test
```

Expected: lint sans sortie, build OK, tests unitaires verts.

- [ ] **Step 2: Validation DB locale**

```bash
docker compose up -d --wait db
DATABASE_URL=postgres://postgres:postgres@localhost:5433/app \
  DB_SSL=false ENSURE_APP_ROLE=false npm run db:migrate
DATABASE_URL=postgres://postgres:postgres@localhost:5433/app npm run test:db

# Deux migrations concurrentes doivent se sérialiser sur l'advisory lock.
( DATABASE_URL=postgres://postgres:postgres@localhost:5433/app DB_SSL=false ENSURE_APP_ROLE=false npm run db:migrate ) &
( DATABASE_URL=postgres://postgres:postgres@localhost:5433/app DB_SSL=false ENSURE_APP_ROLE=false npm run db:migrate ) &
wait

docker compose down -v
```

Expected: migration appliquée, tests DB verts, les deux migrations concurrentes terminent sans erreur.

- [ ] **Step 3: Validation Terraform**

```bash
terraform fmt -check -recursive infra
for dir in infra/bootstrap infra/live/dev infra/live/prod; do
  (cd "$dir" && terraform init -backend=false -input=false -no-color >/dev/null && terraform validate -no-color)
done
```

Expected: `fmt` sans sortie ; `Success! The configuration is valid.` trois fois.

- [ ] **Step 4: Validation YAML et scripts**

```bash
python3 - <<'PY'
import yaml
from pathlib import Path
for path in [
    ".github/workflows/ci.yml",
    ".github/workflows/deploy.yml",
    ".github/workflows/deploy-env.yml",
    ".github/workflows/infra.yml",
    ".github/actions/terraform-plan/action.yml",
]:
    yaml.safe_load(Path(path).read_text())
    print(f"{path}: yaml ok")
PY
bash -n scripts/setup-github-env.sh
bash -n scripts/smoke-test.sh
git diff --check
```

Expected: cinq `yaml ok`, aucune sortie des scripts et de `git diff --check`.

- [ ] **Step 5: Pousser la branche et tester la PR**

```bash
git push -u origin feat/aurora-stateful-app
gh pr create --fill --base main
gh pr checks --watch
```

Expected: `App quality`, `Database`, `Database schema drift`, `Terraform plan (dev)` et les autres checks verts.

- [ ] **Step 6: Merger et déployer dev**

```bash
gh pr merge --squash --delete-branch
# Apply the required status checks (including Database and Database schema drift).
./scripts/protect-main.sh
sleep 10
RUN_ID=$(gh run list --workflow=deploy.yml --limit 1 --json databaseId --jq '.[0].databaseId')
gh run watch "$RUN_ID" --exit-status
```

Expected: `Terraform apply (dev)` crée Aurora/proxy, `Deploy dev` construit l'image, applique la migration, crée l'alias `bootstrap` s'il manque, déploie et passe le smoke test.

Le premier déploiement est greenfield : `Ensure the bootstrap image tag exists`
crée l'alias après la migration, donc le task set blue initial peut devenir sain
avec `/ready` avant d'être remplacé par CodeDeploy. L'ALB peut renvoyer 503
pendant cette fenêtre, attendue et bornée par la durée de la migration.

- [ ] **Step 7: Vérifier le CRUD dev**

```bash
cd /home/eliot/Programming/Perso/AWS/aws-ecs-bluegreen
export AWS_PROFILE=dev-admin
ALB=$(terraform -chdir=infra/live/dev output -raw alb_dns_name)
curl -fsS "http://$ALB/ready"; echo
curl -s -X POST "http://$ALB/items" -H 'content-type: application/json' -d '{"name":"portfolio"}'; echo
curl -s "http://$ALB/items"; echo
```

Expected: `{"status":"ready",...}`, un item créé, puis la liste contient l'item.

- [ ] **Step 8: Appliquer prod (confirmation requise)**

```bash
cd /home/eliot/Programming/Perso/AWS/aws-ecs-bluegreen
git switch main
git pull --ff-only
export AWS_PROFILE=dev-admin
terraform -chdir=infra/live/prod init
terraform -chdir=infra/live/prod plan -var-file=prod.tfvars -out=prod.tfplan
```

**STOP : demander la confirmation explicite avant `terraform apply prod.tfplan`.**

```bash
cd infra/live/prod
export AWS_PROFILE=dev-admin
terraform apply prod.tfplan
cd /home/eliot/Programming/Perso/AWS/aws-ecs-bluegreen
./scripts/setup-github-env.sh prod
```

Expected: cluster Aurora prod avec writer + reader, proxy, task definitions, variables GitHub mises à jour.

- [ ] **Step 9: Tagger et approuver**

```bash
cd /home/eliot/Programming/Perso/AWS/aws-ecs-bluegreen
git tag -a v2.2.0 -m "v2.2.0"
git push origin v2.2.0
sleep 5
RUN_ID=$(gh run list --workflow=deploy.yml --limit 1 --json databaseId --jq '.[0].databaseId')
gh run watch "$RUN_ID"
```

Expected: `plan-prod` vert, `Deploy prod` en attente d'approbation. Approuver dans **Actions → Deploy → Review deployments → prod → Approve and deploy**. Le job applique le plan, exécute la migration, crée l'alias `bootstrap` s'il manque, déploie et passe le smoke test.

- [ ] **Step 10: Vérifier prod**

```bash
cd /home/eliot/Programming/Perso/AWS/aws-ecs-bluegreen
export AWS_PROFILE=dev-admin
ALB=$(terraform -chdir=infra/live/prod output -raw alb_dns_name)
curl -fsS "http://$ALB/ready"; echo
curl -s -X POST "http://$ALB/items" -H 'content-type: application/json' -d '{"name":"prod"}'; echo
curl -s "http://$ALB/items"; echo
aws deploy list-deployments --application-name aws-ecs-bluegreen-prod \
  --deployment-group-name aws-ecs-bluegreen-prod --query 'deployments[0]' --output text
```

Expected: `/ready` OK, CRUD OK, déploiement CodeDeploy réussi.

- [ ] **Step 11: Runbook de restart dev et failover prod (optionnel)**

`dev` n'a qu'un writer : le drill redémarre l'instance, ce n'est pas un test de
failover de zone de disponibilité.

```bash
set -euo pipefail
export AWS_PROFILE=dev-admin
aws rds reboot-db-instance --db-instance-identifier aws-ecs-bluegreen-dev-1
aws rds wait db-instance-available --db-instance-identifier aws-ecs-bluegreen-dev-1
ALB=$(terraform -chdir=infra/live/dev output -raw alb_dns_name)
curl -fsS "http://${ALB}/ready"; echo
./scripts/smoke-test.sh "http://${ALB}"
```

`prod` a un writer et un reader : le failover promeut le reader.

```bash
set -euo pipefail
export AWS_PROFILE=dev-admin
aws rds failover-db-cluster \
  --db-cluster-identifier aws-ecs-bluegreen-prod \
  --target-db-instance-identifier aws-ecs-bluegreen-prod-2
aws rds wait db-cluster-available --db-cluster-identifier aws-ecs-bluegreen-prod
ALB=$(terraform -chdir=infra/live/prod output -raw alb_dns_name)
curl -fsS "http://${ALB}/ready"; echo
./scripts/smoke-test.sh "http://${ALB}"
```

Expected: `/ready` revient à `ready` et le smoke test passe après le
redémarrage en dev et après la promotion du reader en prod, sans redéploiement.

- [ ] **Step 12: Nettoyage (optionnel, confirmation requise)**

Documenter et exécuter la destruction uniquement après confirmation : supprimer la task definition de migration, le proxy, le cluster, les instances et les rôles ; `deletion_protection = false` et `skip_final_snapshot = true` rendent le destroy direct. Conserver le bucket de state et l'OIDC provider.

- [ ] **Step 13: Commiter les corrections éventuelles**

```bash
git add -A
git commit -m "Fix validation findings" || true
```
