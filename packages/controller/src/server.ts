import { createAdaptorServer } from "@hono/node-server";
import { GraphClientErreur, type TEngine } from "@dldc/ts-api/server";
import { jsonCodec } from "@dldc/ts-api/transports/standard/codecs";
import { handleStandard } from "@dldc/ts-api/transports/standard/server";
import { Hono, type Context } from "hono";
import type { Server } from "node:http";
import { join } from "node:path";
import { isAuthorized } from "./auth.ts";
import { BackupNotFoundError, BackupStore, BackupValidationError } from "./backup/store.ts";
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
  type PublicStorageApi,
  type ServicesApi,
  type UpdatesApi,
} from "./public-graph.ts";
import { StorageValidationError, VolumeInUseError, VolumeNotFoundError } from "./storage/errors.ts";
import { UpdateConflictError, UpdateLaunchError, UpdateUnavailableError } from "./update/errors.ts";
import { ScheduleStore, ScheduleValidationError } from "./schedule/store.ts";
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
  backups: BackupStore = new BackupStore(config.rootDir),
  schedule: ScheduleStore = new ScheduleStore(config.rootDir),
  updates?: UpdatesApi,
  storage?: PublicStorageApi,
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
        backups,
        schedule,
        undefined,
        updates,
        storage,
        config.environment,
      ).engine;
    }
    return publicEngine;
  };

  app.get("/status", (context) => context.text("ok"));

  // Deliberately unauthenticated: the `/api/graph` standard transport is the
  // management UI backend and must only be exposed through an authenticating
  // reverse proxy. Every other `/api/*` route remains bearer-authenticated.
  const graphHandler = async (context: Context): Promise<Response> => {
    const engine = requirePublicGraphEngine();
    return await handleGraphRequest(engine, context.req.raw);
  };
  // Standard discovery lives at the transport base URL (`/api/graph` and
  // `/api/graph/`); endpoint calls keep the existing GET/POST web-transport
  // routes under `/api/graph/*`.
  app.all("/api/graph", graphHandler);
  app.all("/api/graph/", graphHandler);
  app.get("/api/graph/*", graphHandler);
  app.post("/api/graph/*", graphHandler);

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

  app.delete("/api/secrets/undeclared/:group/:name", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    return context.json(
      await secrets.deleteUndeclaredValue(context.req.param("group"), context.req.param("name")),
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

  app.get("/api/backups", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    return context.json({ backups: await backups.list() });
  });

  app.get("/api/backups/:service", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    const service = context.req.param("service");
    const state = await backups.get(service);
    if (state === null) {
      throw new BackupNotFoundError(service);
    }
    return context.json(state);
  });

  app.put("/api/backups/:service/backup", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    const body = await readJsonBody(context);
    return context.json(await backups.recordBackup(context.req.param("service"), body));
  });

  app.put("/api/backups/:service/restore", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    const body = await readJsonBody(context);
    return context.json(await backups.recordRestore(context.req.param("service"), body));
  });

  app.get("/api/schedule", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    return context.json({ nextRun: await schedule.current() });
  });

  app.delete("/api/schedule", async (context) => {
    if (!authorized(context)) {
      return context.json({ error: "unauthorized" }, 401);
    }
    return context.json({ nextRun: await schedule.clear() });
  });

  app.notFound((context) => context.json({ error: "not found" }, 404));

  app.onError((error, context) => {
    if (
      error instanceof SecretValidationError ||
      error instanceof BackupValidationError ||
      error instanceof ScheduleValidationError ||
      error instanceof NoDeployHistoryError ||
      error instanceof InvalidDeployRunIdError ||
      error instanceof UpdateUnavailableError ||
      error instanceof UpdateLaunchError ||
      error instanceof StorageValidationError
    ) {
      return context.json({ error: error.message }, 400);
    }
    if (error instanceof UpdateConflictError || error instanceof VolumeInUseError) {
      return context.json({ error: error.message }, 409);
    }
    if (
      error instanceof SecretNotFoundError ||
      error instanceof ServiceNotFoundError ||
      error instanceof DeployRunNotFoundError ||
      error instanceof BackupNotFoundError ||
      error instanceof VolumeNotFoundError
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
  backups: BackupStore = new BackupStore(config.rootDir),
  schedule: ScheduleStore = new ScheduleStore(config.rootDir),
  updates?: UpdatesApi,
  storage?: PublicStorageApi,
): Server {
  // createAdaptorServer uses node:http by default; the cast narrows away the
  // optional http2/https variants in its return type.
  return createAdaptorServer({
    fetch: createApp(
      config,
      apply,
      secrets,
      services,
      obsolete,
      redeploy,
      publicGraphEngine,
      backups,
      schedule,
      updates,
      storage,
    ).fetch,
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

interface GraphFailure {
  status: number;
  message: string;
}

/**
 * Run one ts-api standard transport request while preserving the controller's
 * existing domain error mapping and `{ error }` response shape.
 *
 * `handleStandard` serves plain-JSON discovery at the base URL and delegates
 * endpoint requests to `handleWeb`, which handles transport-level errors
 * (malformed JSON/args, method constraints) itself and maps thrown errors
 * through `GraphClientErreur` vs generic 500 `{ message }`. Recording failures
 * inside `engine.run` lets us rewrite them to the controller's historical
 * status/body without leaking unexpected server errors.
 */
async function handleGraphRequest(engine: TEngine, request: Request): Promise<Response> {
  let failure: GraphFailure | undefined;

  const recordingEngine: TEngine = {
    graph: engine.graph,
    entries: engine.entries,
    async run(query, extendsCtx) {
      try {
        return await engine.run(query, extendsCtx);
      } catch (error) {
        failure = mapGraphFailure(error);
        throw error;
      }
    },
    runIterable(query, extendsCtx) {
      try {
        const iterable = engine.runIterable(query, extendsCtx);
        return recordIterableFailure(iterable);
      } catch (error) {
        failure = mapGraphFailure(error);
        throw error;
      }
    },
  };

  function recordIterableFailure(iterable: AsyncIterable<unknown>): AsyncIterable<unknown> {
    return (async function* () {
      try {
        yield* iterable;
      } catch (error) {
        failure = mapGraphFailure(error);
        throw error;
      }
    })();
  }

  const response = await handleStandard(recordingEngine, request, {
    basePath: "/api/graph",
    codec: jsonCodec,
  });
  return await rewriteGraphResponse(response, failure);
}

function mapGraphFailure(error: unknown): GraphFailure {
  if (
    error instanceof SecretValidationError ||
    error instanceof BackupValidationError ||
    error instanceof ScheduleValidationError ||
    error instanceof NoDeployHistoryError ||
    error instanceof InvalidDeployRunIdError ||
    error instanceof UpdateUnavailableError ||
    error instanceof UpdateLaunchError ||
    error instanceof StorageValidationError ||
    GraphClientErreur.has(error)
  ) {
    return { status: 400, message: errorMessage(error) };
  }
  if (error instanceof UpdateConflictError || error instanceof VolumeInUseError) {
    return { status: 409, message: errorMessage(error) };
  }
  if (
    error instanceof SecretNotFoundError ||
    error instanceof ServiceNotFoundError ||
    error instanceof DeployRunNotFoundError ||
    error instanceof BackupNotFoundError ||
    error instanceof VolumeNotFoundError
  ) {
    return { status: 404, message: errorMessage(error) };
  }
  console.error(error);
  return { status: 500, message: "internal server error" };
}

async function rewriteGraphResponse(
  response: Response,
  failure: GraphFailure | undefined,
): Promise<Response> {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");

  if (failure !== undefined) {
    return Response.json({ error: failure.message }, { status: failure.status, headers });
  }
  if (response.ok) {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  let message = `request failed with status ${String(response.status)}`;
  try {
    const payload = (await response.json()) as unknown;
    if (isPlainRecord(payload)) {
      if (typeof payload.message === "string" && payload.message.trim() !== "") {
        message = payload.message;
      } else if (typeof payload.error === "string" && payload.error.trim() !== "") {
        message = payload.error;
      }
    }
  } catch {
    // Keep the status-based fallback when the error body is not JSON.
  }
  return Response.json({ error: message }, { status: response.status, headers });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
