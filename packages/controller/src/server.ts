import { createAdaptorServer } from "@hono/node-server";
import { GraphClientErreur, type TEngine } from "@dldc/ts-api/server";
import { parseBody } from "@dldc/ts-api/transports/http/server";
import { Hono, type Context } from "hono";
import type { Server } from "node:http";
import { join } from "node:path";
import { isAuthorized } from "./auth.ts";
import type { Config } from "./config.ts";
import {
  NoDeployHistoryError,
  type ApplyRequest,
  type ApplyResult,
  type RedeployRequest,
} from "./pipeline/apply.ts";
import {
  DeployRunNotFoundError,
  DeployRunStore,
  InvalidDeployRunIdError,
} from "./pipeline/runs.ts";
import {
  createPublicGraphEngine,
  listServiceSummaries,
  removeService,
  ServiceNotFoundError,
  type ServicesApi,
} from "./public-graph.ts";
import { isPlainRecord } from "./secrets/declarations.ts";
import { SecretNotFoundError, SecretValidationError } from "./secrets/errors.ts";
import { SecretsStore } from "./secrets/store.ts";
import { ObsoleteStore } from "./service/obsolete.ts";
import { InvalidPackageError } from "@dldc/deployer-artifact";

export type { ServicesApi };

/** Deploy archives are small; anything bigger is rejected before parsing. */
export const MAX_APPLY_BYTES = 20 * 1024 * 1024;

export type ApplyHandler = (request: ApplyRequest) => Promise<ApplyResult>;
export type RedeployHandler = (request: RedeployRequest) => Promise<ApplyResult>;

export function createApp(
  config: Config,
  apply: ApplyHandler,
  secrets: SecretsStore = new SecretsStore(join(config.rootDir, "secrets")),
  services?: ServicesApi,
  obsolete: ObsoleteStore = new ObsoleteStore(config.rootDir),
  redeploy?: RedeployHandler,
  publicGraphEngine?: TEngine,
): Hono {
  const app = new Hono();

  app.use("*", async (context, next) => {
    await next();
    context.header("cache-control", "no-store");
  });

  const authorized = (context: Context): boolean =>
    isAuthorized(context.req.header("authorization"), config.publicToken);

  const requireServices = (): ServicesApi => {
    if (services === undefined) {
      throw new Error("services API is not configured");
    }
    return services;
  };

  const requireRedeploy = (): RedeployHandler => {
    if (redeploy === undefined) {
      throw new Error("redeploy API is not configured");
    }
    return redeploy;
  };

  let publicEngine = publicGraphEngine;
  const requirePublicGraphEngine = (): TEngine => {
    if (publicEngine === undefined) {
      publicEngine = createPublicGraphEngine(
        requireServices(),
        secrets,
        obsolete,
        () => requireRedeploy()({}),
        new DeployRunStore(config.rootDir),
      ).engine;
    }
    return publicEngine;
  };

  app.get("/status", (context) => context.text("ok"));

  // Deliberately unauthenticated: `POST /api/graph` is the management UI
  // backend and must only be exposed through an authenticating reverse proxy.
  // Every other `/api/*` route remains bearer-authenticated.
  app.post("/api/graph", async (context) => {
    const engine = requirePublicGraphEngine();

    let rawBody: unknown;
    try {
      rawBody = await context.req.json();
    } catch {
      return context.json({ error: "request body must be valid JSON" }, 400);
    }

    let query;
    try {
      query = parseBody(rawBody);
    } catch (error) {
      return context.json({ error: errorMessage(error) }, 400);
    }

    try {
      const result = await engine.run(query);
      return context.json(result as never);
    } catch (error) {
      if (
        error instanceof SecretValidationError ||
        error instanceof NoDeployHistoryError ||
        error instanceof InvalidDeployRunIdError ||
        GraphClientErreur.has(error)
      ) {
        return context.json({ error: errorMessage(error) }, 400);
      }
      if (
        error instanceof SecretNotFoundError ||
        error instanceof ServiceNotFoundError ||
        error instanceof DeployRunNotFoundError
      ) {
        return context.json({ error: errorMessage(error) }, 404);
      }
      throw error;
    }
  });

  app.post("/api/apply", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }

    const declared = Number(context.req.header("content-length") ?? "0");
    if (declared > MAX_APPLY_BYTES) {
      return context.json({ error: `archive exceeds ${String(MAX_APPLY_BYTES)} bytes` }, 413);
    }

    const body = new Uint8Array(await context.req.arrayBuffer());
    if (body.byteLength === 0) {
      return context.json({ error: "empty archive" }, 400);
    }
    if (body.byteLength > MAX_APPLY_BYTES) {
      return context.json({ error: `archive exceeds ${String(MAX_APPLY_BYTES)} bytes` }, 413);
    }

    try {
      const result = await apply({ tar: body, message: context.req.query("message") });
      return context.json(result);
    } catch (error) {
      if (error instanceof InvalidPackageError) {
        return context.json({ error: error.message }, 400);
      }
      throw error;
    }
  });

  app.post("/api/redeploy", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }

    try {
      const result = await requireRedeploy()({ message: context.req.query("message") });
      return context.json(result);
    } catch (error) {
      if (error instanceof NoDeployHistoryError) {
        return context.json({ error: error.message }, 400);
      }
      throw error;
    }
  });

  app.get("/api/services", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }

    const entries = await listServiceSummaries(requireServices(), obsolete);
    return context.json({ services: entries });
  });

  app.delete("/api/services/:name", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }

    return context.json(
      await removeService(requireServices(), obsolete, context.req.param("name")),
    );
  });

  app.get("/api/secrets", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    return context.json(await secrets.view());
  });

  app.get("/api/secrets/backup", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    return context.json(await secrets.backup());
  });

  app.post("/api/secrets/restore", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    const body = await readJsonBody(context);
    return context.json(await secrets.restore(body));
  });

  app.put("/api/secrets/:group/:name", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    const body = asObject(await readJsonBody(context), "request body");
    if (!Object.hasOwn(body, "value") || typeof body.value !== "string") {
      throw new SecretValidationError('request body must be {"value": "..."}');
    }
    return context.json(
      await secrets.setValue(context.req.param("group"), context.req.param("name"), body.value),
    );
  });

  app.delete("/api/secrets/:group/:name", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    return context.json(
      await secrets.deleteValue(context.req.param("group"), context.req.param("name")),
    );
  });

  app.post("/api/secrets/:group/:name/generate", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    return context.json(
      await secrets.generateValue(context.req.param("group"), context.req.param("name")),
    );
  });

  app.put("/api/secrets/:group", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    const group = context.req.param("group");
    const body = asObject(await readJsonBody(context), "request body");
    if (!Object.hasOwn(body, "values")) {
      throw new SecretValidationError('request body must be {"values": {...}}');
    }
    const rawValues = asObject(body.values, "values");
    const values: Record<string, string> = Object.create(null);
    for (const [name, value] of Object.entries(rawValues)) {
      if (typeof value !== "string") {
        throw new SecretValidationError(`secret ${group}/${name}: value must be a string`);
      }
      values[name] = value;
    }
    return context.json(await secrets.setGroup(group, values));
  });

  app.notFound((context) => context.json({ error: "not found" }, 404));

  app.onError((error, context) => {
    if (
      error instanceof SecretValidationError ||
      error instanceof NoDeployHistoryError ||
      error instanceof InvalidDeployRunIdError
    ) {
      return context.json({ error: error.message }, 400);
    }
    if (
      error instanceof SecretNotFoundError ||
      error instanceof ServiceNotFoundError ||
      error instanceof DeployRunNotFoundError
    ) {
      return context.json({ error: error.message }, 404);
    }
    console.error(error);
    return context.json({ error: "internal server error" }, 500);
  });

  return app;
}

export function createServer(
  config: Config,
  apply: ApplyHandler,
  secrets: SecretsStore = new SecretsStore(join(config.rootDir, "secrets")),
  services?: ServicesApi,
  obsolete: ObsoleteStore = new ObsoleteStore(config.rootDir),
  redeploy?: RedeployHandler,
  publicGraphEngine?: TEngine,
): Server {
  // createAdaptorServer uses node:http by default; the cast narrows away the
  // optional http2/https variants in its return type.
  return createAdaptorServer({
    fetch: createApp(config, apply, secrets, services, obsolete, redeploy, publicGraphEngine).fetch,
  }) as Server;
}

async function readJsonBody(context: Context): Promise<unknown> {
  const text = await context.req.text();
  if (text.trim() === "") {
    throw new SecretValidationError("request body is required");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SecretValidationError("request body must be valid JSON");
  }
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new SecretValidationError(`${label} must be a JSON object`);
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
