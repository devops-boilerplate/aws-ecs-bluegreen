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
