import type { PublicGraph } from "@dldc/deployer-api";
import { query, queryToObject, type TQuery } from "@dldc/ts-api/client";
import { queryOptions } from "@tanstack/react-query";

/** Typed client for the public management schema served at `POST /api/graph`. */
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
  fetchImpl?: typeof fetch;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "AbortError"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessageFromPayload(payload: unknown, status: number, statusText: string): string {
  if (isRecord(payload) && typeof payload.error === "string" && payload.error.trim() !== "") {
    return payload.error;
  }
  const detail = statusText.trim();
  return detail === ""
    ? `Request failed with status ${String(status)}.`
    : `Request failed with status ${String(status)} (${detail}).`;
}

/**
 * Execute one typed graph query against the controller.
 *
 * The request body is the ts-api `{ path, args }` envelope; the response is the
 * raw JSON result. Errors are normalized into `ApiError` except aborts, which
 * propagate unchanged so TanStack Query can ignore cancelled requests.
 */
export async function execute<R>(apiQuery: TQuery<R>, options: ExecuteOptions = {}): Promise<R> {
  const { path, args } = queryToObject(apiQuery);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);

  let response: Response;
  try {
    response = await fetchImpl(options.endpoint ?? DEFAULT_GRAPH_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, args }),
      credentials: "same-origin",
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new ApiError("Could not reach the controller. Check your connection and try again.");
  }

  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new ApiError("Could not read the controller response.");
  }

  let payload: unknown;
  if (text.trim() !== "") {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      if (response.ok) {
        throw new ApiError("The controller returned a response that was not valid JSON.");
      }
    }
  }

  if (!response.ok) {
    throw new ApiError(
      errorMessageFromPayload(payload, response.status, response.statusText),
      response.status,
    );
  }

  if (text.trim() === "") {
    throw new ApiError("The controller returned an empty response.");
  }

  return payload as R;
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
};

export const servicesListQueryOptions = queryOptions({
  queryKey: queryKeys.services,
  queryFn: ({ signal }) => execute(graph.PublicGraph.services.list(), { signal }),
});

export const secretsViewQueryOptions = queryOptions({
  queryKey: queryKeys.secrets,
  queryFn: ({ signal }) => execute(graph.PublicGraph.secrets.view(), { signal }),
});

export const deploysListQueryOptions = queryOptions({
  queryKey: queryKeys.deploys,
  queryFn: ({ signal }) => execute(graph.PublicGraph.deploys.list(), { signal }),
});

export function deployRunQueryOptions(runId: string) {
  return queryOptions({
    queryKey: queryKeys.deployRun(runId),
    queryFn: ({ signal }) => execute(graph.PublicGraph.deploys.get(runId), { signal }),
  });
}

export const publicGraph = graph.PublicGraph;
