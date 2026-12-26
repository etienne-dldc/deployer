import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, DEFAULT_GRAPH_ENDPOINT, executeMutation, executeQuery, graph } from "./api.ts";

interface CapturedRequest {
  url: URL;
  init: RequestInit | undefined;
}

function mockFetch(
  handler: (url: URL, init: RequestInit | undefined) => Response | Promise<Response>,
) {
  const requests: CapturedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    requests.push({ url, init });
    return await handler(url, init);
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchImpl);
  return { requests };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("executeQuery / executeMutation", () => {
  it("GETs short queries with the web transport using the endpoint override", async () => {
    const controller = new AbortController();
    const { requests } = mockFetch(() =>
      jsonResponse([{ name: "caddy", image: "caddy:2", replicas: 1, toDelete: false }]),
    );
    const endpoint = "https://deployer.example.com/api/graph";

    const result = await executeQuery(graph.PublicGraph.services.list(), {
      endpoint,
      signal: controller.signal,
    });

    expect(result).toEqual([{ name: "caddy", image: "caddy:2", replicas: 1, toDelete: false }]);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.url.toString()).toBe(`${endpoint}/PublicGraph.services.list?()`);
    expect(request.init?.method).toBe("GET");
    expect(request.init?.credentials).toBe("same-origin");
    expect(request.init?.signal).toBe(controller.signal);
    expect(request.init?.headers).toEqual({ "Content-Type": "application/json" });
    expect(request.init?.body).toBeUndefined();
  });

  it("builds the default base URL from window.location.origin", async () => {
    vi.stubGlobal("window", { location: { origin: "https://ui.example.com" } });
    const { requests } = mockFetch(() => jsonResponse("backup text\n"));

    await expect(executeQuery(graph.PublicGraph.secrets.backup())).resolves.toBe("backup text\n");
    expect(requests[0]?.url.toString()).toBe(
      "https://ui.example.com/api/graph/PublicGraph.secrets.backup?()",
    );
    expect(DEFAULT_GRAPH_ENDPOINT).toBe("/api/graph");
  });

  it("queries backup state and schedule through the public graph", async () => {
    const backups = [
      {
        service: "postgres",
        lastBackup: { at: "2026-02-01T00:00:00.000Z", metadata: [] },
        lastRestore: null,
      },
    ];
    const backupsMock = mockFetch(() => jsonResponse(backups));
    await expect(executeQuery(graph.PublicGraph.backups.list())).resolves.toEqual(backups);
    expect(backupsMock.requests[0]?.url.pathname).toBe("/api/graph/PublicGraph.backups.list");

    const schedule = { nextRun: { at: "2026-03-01T00:00:00.000Z", reason: "nightly" } };
    const scheduleMock = mockFetch(() => jsonResponse(schedule));
    await expect(executeQuery(graph.PublicGraph.schedule.get())).resolves.toEqual(schedule);
    expect(scheduleMock.requests[0]?.url.pathname).toBe("/api/graph/PublicGraph.schedule.get");

    const clearMock = mockFetch(() => jsonResponse({ nextRun: null }));
    await expect(executeMutation(graph.PublicGraph.schedule.clear())).resolves.toEqual({
      nextRun: null,
    });
    expect(clearMock.requests[0]?.url.pathname).toBe("/api/graph/PublicGraph.schedule.clear");
    expect(clearMock.requests[0]?.init?.method).toBe("POST");
  });

  it("queries controller update status and starts updates through the public graph", async () => {
    const status = {
      currentVersion: "0.8.0",
      latestVersion: "0.9.0",
      updateAvailable: true,
      enabled: true,
      disabledReason: null,
      state: "idle",
      fromVersion: null,
      toVersion: null,
      startedAt: null,
      finishedAt: null,
      error: null,
      rolledBack: null,
      checkedAt: "2026-02-01T00:00:00.000Z",
      checkError: null,
    } as const;
    const statusMock = mockFetch(() => jsonResponse(status));

    await expect(executeQuery(graph.PublicGraph.updates.status())).resolves.toEqual(status);
    const statusRequest = statusMock.requests[0]!;
    expect(statusRequest.url.pathname).toBe("/api/graph/PublicGraph.updates.status");
    expect(statusRequest.url.search).toBe("?()");
    expect(statusRequest.init?.method).toBe("GET");

    const updating = {
      ...status,
      state: "updating",
      fromVersion: "0.8.0",
      toVersion: "0.9.0",
      startedAt: "2026-02-01T00:01:00.000Z",
    } as const;
    const startMock = mockFetch(() => jsonResponse(updating));
    await expect(executeMutation(graph.PublicGraph.updates.start())).resolves.toEqual(updating);
    const startRequest = startMock.requests[0]!;
    expect(startRequest.url.pathname).toBe("/api/graph/PublicGraph.updates.start");
    expect(startRequest.init?.method).toBe("POST");
    expect(JSON.parse(startRequest.init?.body as string)).toEqual([]);

    mockFetch(() => jsonResponse({ error: "deploy run is active" }, 409));
    await expect(executeMutation(graph.PublicGraph.updates.start())).rejects.toMatchObject({
      name: "ApiError",
      status: 409,
    });
  });

  it("queries the controller environment identity through the public graph", async () => {
    const environment = {
      configured: true,
      name: "Prod EU",
      kind: "production",
      color: "red",
    } as const;
    const mock = mockFetch(() => jsonResponse(environment));

    await expect(executeQuery(graph.PublicGraph.environment.get())).resolves.toEqual(environment);
    const request = mock.requests[0]!;
    expect(request.url.pathname).toBe("/api/graph/PublicGraph.environment.get");
    expect(request.url.search).toBe("?()");
    expect(request.init?.method).toBe("GET");
  });

  it("queries volume inspection through the public graph", async () => {
    const inspection = {
      name: "scratch",
      driver: "local",
      createdAt: null,
      labels: [],
      inUse: false,
      usedBy: [],
      totalBytes: 5,
      entries: [{ name: "a.txt", type: "file", bytes: 5, modifiedAt: null }],
      truncated: false,
    } as const;
    const mock = mockFetch(() => jsonResponse(inspection));

    await expect(executeQuery(graph.PublicGraph.volumes.inspect("scratch"))).resolves.toEqual(
      inspection,
    );
    const request = mock.requests[0]!;
    expect(request.url.pathname).toBe("/api/graph/PublicGraph.volumes.inspect");
    expect(request.url.search).toBe("?(scratch)");
    expect(request.init?.method).toBe("GET");
  });

  it("sends deploy list and deploy log query paths with JsonURL args", async () => {
    const summaries = [
      {
        runId: "550e8400-e29b-41d4-a716-446655440000",
        kind: "redeploy",
        status: "running",
        commit: "abcdef123456",
        startedAt: "2026-01-02T10:00:00.000Z",
        finishedAt: null,
      },
    ] as const;
    const listMock = mockFetch(() => jsonResponse(summaries));

    await expect(executeQuery(graph.PublicGraph.deploys.list())).resolves.toEqual(summaries);
    expect(listMock.requests[0]?.url.toString()).toBe(
      "http://localhost/api/graph/PublicGraph.deploys.list?()",
    );

    const run = {
      ...summaries[0],
      status: "success",
      finishedAt: "2026-01-02T10:00:05.000Z",
      logs: "deploy output\n",
    } as const;
    const getMock = mockFetch(() => jsonResponse(run));

    await expect(executeQuery(graph.PublicGraph.deploys.get(summaries[0].runId))).resolves.toEqual(
      run,
    );
    const getRequest = getMock.requests[0]!;
    expect(getRequest.url.pathname).toBe("/api/graph/PublicGraph.deploys.get");
    expect(getRequest.url.search).toBe(`?(${summaries[0].runId})`);
    expect(getRequest.init?.method).toBe("GET");
  });

  it("POSTs mutations with the args array and preserves failed run results", async () => {
    const result = {
      runId: "run-2",
      commit: null,
      status: "failed",
      logs: "redeploy failed\n",
    } as const;
    const { requests } = mockFetch(() => jsonResponse(result));

    await expect(
      executeMutation(graph.PublicGraph.redeploy.last(), {
        endpoint: "http://127.0.0.1:8787/api/graph",
      }),
    ).resolves.toEqual(result);

    const request = requests[0]!;
    expect(request.url.toString()).toBe(
      "http://127.0.0.1:8787/api/graph/PublicGraph.redeploy.last",
    );
    expect(request.init?.method).toBe("POST");
    expect(request.init?.credentials).toBe("same-origin");
    expect(request.init?.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(request.init?.body as string)).toEqual([]);
  });

  it("POSTs redeploy starts and returns the running run id", async () => {
    const { requests } = mockFetch(() => jsonResponse({ runId: "run-start" }));

    await expect(executeMutation(graph.PublicGraph.redeploy.start())).resolves.toEqual({
      runId: "run-start",
    });
    const request = requests[0]!;
    expect(request.url.pathname).toBe("/api/graph/PublicGraph.redeploy.start");
    expect(request.init?.method).toBe("POST");
    expect(JSON.parse(request.init?.body as string)).toEqual([]);
  });

  it("POSTs mutation arguments as the raw args array", async () => {
    const { requests } = mockFetch(() => jsonResponse({ name: "old-site", deleted: true }));

    await expect(executeMutation(graph.PublicGraph.services.remove("old-site"))).resolves.toEqual({
      name: "old-site",
      deleted: true,
    });

    const request = requests[0]!;
    expect(request.url.pathname).toBe("/api/graph/PublicGraph.services.remove");
    expect(request.init?.method).toBe("POST");
    expect(JSON.parse(request.init?.body as string)).toEqual(["old-site"]);
  });

  it("POSTs undeclared stored value deletion through the public graph", async () => {
    const result = { group: "legacy", name: "OLD", deleted: true };
    const { requests } = mockFetch(() => jsonResponse(result));

    await expect(
      executeMutation(graph.PublicGraph.secrets.deleteUndeclaredValue("legacy", "OLD")),
    ).resolves.toEqual(result);

    const request = requests[0]!;
    expect(request.url.pathname).toBe("/api/graph/PublicGraph.secrets.deleteUndeclaredValue");
    expect(request.init?.method).toBe("POST");
    expect(JSON.parse(request.init?.body as string)).toEqual(["legacy", "OLD"]);
  });

  it("normalizes HTTP errors into ApiError with the extracted status", async () => {
    mockFetch(() => jsonResponse({ error: 'service "ghost" not found' }, 404));

    await expect(executeMutation(graph.PublicGraph.services.remove("ghost"))).rejects.toMatchObject(
      {
        name: "ApiError",
        message: "Request failed with status 404.",
        status: 404,
      },
    );

    mockFetch(() => new Response("Bad gateway", { status: 502, statusText: "Bad Gateway" }));

    const error = await executeQuery(graph.PublicGraph.services.list()).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 502 });
    expect((error as ApiError).message).toContain("502");
  });

  it("normalizes successful non-JSON and empty responses into ApiError", async () => {
    mockFetch(() => new Response("<html>proxy error</html>", { status: 200 }));
    await expect(executeQuery(graph.PublicGraph.services.list())).rejects.toThrow(/not valid JSON/);

    mockFetch(() => new Response("", { status: 200 }));
    await expect(executeQuery(graph.PublicGraph.services.list())).rejects.toThrow(/not valid JSON/);
  });

  it("normalizes network failures but propagates aborts", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(executeQuery(graph.PublicGraph.services.list())).rejects.toMatchObject({
      name: "ApiError",
      message: expect.stringMatching(/Could not reach/),
      status: null,
    });

    const abort = new DOMException("The operation was aborted", "AbortError");
    vi.stubGlobal("fetch", async () => {
      throw abort;
    });
    const caught = await executeQuery(graph.PublicGraph.services.list()).catch(
      (error: unknown) => error,
    );
    expect(caught).toBe(abort);
  });
});
