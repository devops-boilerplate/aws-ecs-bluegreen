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
