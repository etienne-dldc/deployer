import type { PublicGraph } from "@dldc/deployer-api";
import { query, type TQuery } from "@dldc/ts-api/client";
import { execMutation, execQuery } from "@dldc/ts-api/transports/web/client";
import type { MutationResult, QueryResult } from "@dldc/ts-api/transports/web/types";
import { queryOptions } from "@tanstack/react-query";

/** Typed client for the public management schema served at `/api/graph/*`. */
export const graph = query<{ PublicGraph: PublicGraph }>();

export const DEFAULT_GRAPH_ENDPOINT = "/api/graph";

export class ApiError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export interface ExecuteOptions {
  signal?: AbortSignal;
  endpoint?: string;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "AbortError"
  );
}

function httpStatusFromError(error: Error): number | null {
  const match = /^HTTP error! status: (\d+)$/.exec(error.message);
  if (match === null) return null;
  const status = Number(match[1]);
  return Number.isFinite(status) ? status : null;
}

function normalizeError(error: unknown): unknown {
  if (isAbortError(error)) return error;
  if (error instanceof ApiError) return error;
  if (error instanceof Error) {
    const status = httpStatusFromError(error);
    if (status !== null) {
      return new ApiError(`Request failed with status ${String(status)}.`, status);
    }
    if (error instanceof SyntaxError) {
      return new ApiError("The controller returned a response that was not valid JSON.");
    }
    if (error instanceof TypeError) {
      return new ApiError("Could not reach the controller. Check your connection and try again.");
    }
    if (error.message.trim() !== "") {
      return new ApiError(error.message);
    }
  }
  return new ApiError("Could not reach the controller. Check your connection and try again.");
}

/**
 * Build the absolute base URL expected by ts-api's web transport client.
 * The client appends the encoded endpoint path to this URL, so it must end in
 * `/api/graph` (without a trailing slash).
 */
function resolveBaseUrl(endpoint: string | undefined): string {
  const raw = endpoint ?? DEFAULT_GRAPH_ENDPOINT;
  const origin = typeof window === "undefined" ? "http://localhost" : window.location.origin;
  const url = new URL(raw, origin);
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString();
}

function transportInit(options: ExecuteOptions): RequestInit {
  return {
    credentials: "same-origin",
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
}

/** Execute one typed `QueryResult` endpoint against the controller. */
export async function executeQuery<R>(
  apiQuery: TQuery<QueryResult<R>>,
  options: ExecuteOptions = {},
): Promise<R> {
  try {
    return await execQuery(apiQuery, resolveBaseUrl(options.endpoint), transportInit(options));
  } catch (error) {
    throw normalizeError(error);
  }
}

/** Execute one typed `MutationResult` endpoint against the controller. */
export async function executeMutation<R>(
  apiQuery: TQuery<MutationResult<R>>,
  options: ExecuteOptions = {},
): Promise<R> {
  try {
    return await execMutation(apiQuery, resolveBaseUrl(options.endpoint), transportInit(options));
  } catch (error) {
    throw normalizeError(error);
  }
}

export function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message.trim() !== "") return error.message;
  return "An unexpected error occurred.";
}

export const queryKeys = {
  services: ["services"] as const,
  secrets: ["secrets"] as const,
  deploys: ["deploys"] as const,
  deployRun: (runId: string) => ["deploys", runId] as const,
  backups: ["backups"] as const,
  schedule: ["schedule"] as const,
  updates: ["updates"] as const,
  environment: ["environment"] as const,
  storage: ["storage"] as const,
  volumes: ["volumes"] as const,
  volumeInspection: (name: string) => ["volumes", "inspect", name] as const,
};

export const servicesListQueryOptions = queryOptions({
  queryKey: queryKeys.services,
  queryFn: ({ signal }) => executeQuery(graph.PublicGraph.services.list(), { signal }),
});

export const secretsViewQueryOptions = queryOptions({
  queryKey: queryKeys.secrets,
  queryFn: ({ signal }) => executeQuery(graph.PublicGraph.secrets.view(), { signal }),
});

export const deploysListQueryOptions = queryOptions({
  queryKey: queryKeys.deploys,
  queryFn: ({ signal }) => executeQuery(graph.PublicGraph.deploys.list(), { signal }),
});

export function deployRunQueryOptions(runId: string) {
  return queryOptions({
    queryKey: queryKeys.deployRun(runId),
    queryFn: ({ signal }) => executeQuery(graph.PublicGraph.deploys.get(runId), { signal }),
  });
}

export const backupsListQueryOptions = queryOptions({
  queryKey: queryKeys.backups,
  queryFn: ({ signal }) => executeQuery(graph.PublicGraph.backups.list(), { signal }),
});

export const scheduleQueryOptions = queryOptions({
  queryKey: queryKeys.schedule,
  queryFn: ({ signal }) => executeQuery(graph.PublicGraph.schedule.get(), { signal }),
});

export const updatesStatusQueryOptions = queryOptions({
  queryKey: queryKeys.updates,
  queryFn: ({ signal }) => executeQuery(graph.PublicGraph.updates.status(), { signal }),
});

export const environmentQueryOptions = queryOptions({
  queryKey: queryKeys.environment,
  queryFn: ({ signal }) => executeQuery(graph.PublicGraph.environment.get(), { signal }),
});

export const storageStatusQueryOptions = queryOptions({
  queryKey: queryKeys.storage,
  queryFn: ({ signal }) => executeQuery(graph.PublicGraph.storage.status(), { signal }),
});

export const volumesListQueryOptions = queryOptions({
  queryKey: queryKeys.volumes,
  queryFn: ({ signal }) => executeQuery(graph.PublicGraph.volumes.list(), { signal }),
});

export function volumeInspectionQueryOptions(name: string) {
  return queryOptions({
    queryKey: queryKeys.volumeInspection(name),
    queryFn: ({ signal }) => executeQuery(graph.PublicGraph.volumes.inspect(name), { signal }),
  });
}

export const publicGraph = graph.PublicGraph;
