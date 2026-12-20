import { describe, expect, it } from "vitest";
import { ApiError, DEFAULT_GRAPH_ENDPOINT, execute, graph } from "./api.ts";

interface CapturedRequest {
  input: string | URL | Request;
  init: RequestInit | undefined;
}

function mockFetch(handler: (init: RequestInit | undefined) => Response | Promise<Response>) {
  const requests: CapturedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ input, init });
    return await handler(init);
  }) as typeof fetch;
  return { fetchImpl, requests };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("execute", () => {
  it("posts the ts-api envelope to /api/graph with same-origin credentials and no auth", async () => {
    const controller = new AbortController();
    const { fetchImpl, requests } = mockFetch(() =>
      jsonResponse([{ name: "caddy", image: "caddy:2", replicas: 1, toDelete: false }]),
    );

    const result = await execute(graph.PublicGraph.services.list(), {
      fetchImpl,
      signal: controller.signal,
    });

    expect(result).toEqual([{ name: "caddy", image: "caddy:2", replicas: 1, toDelete: false }]);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.input).toBe(DEFAULT_GRAPH_ENDPOINT);
    expect(request.init?.method).toBe("POST");
    expect(request.init?.credentials).toBe("same-origin");
    expect(request.init?.signal).toBe(controller.signal);
    expect(request.init?.headers).toEqual({ "Content-Type": "application/json" });
    const body = request.init?.body;
    expect(typeof body).toBe("string");
    expect(JSON.parse(body as string)).toEqual({
      path: ["PublicGraph", "services", "list"],
      args: [],
    });
  });

  it("serializes arguments and returns raw string results", async () => {
    const backupText = '{\n  "version": 1,\n  "groups": {}\n}\n';
    const { fetchImpl, requests } = mockFetch(() => jsonResponse(backupText));

    const result = await execute(graph.PublicGraph.secrets.backup(), { fetchImpl });

    expect(result).toBe(backupText);
    expect(requests[0]?.init?.body).toBeDefined();
  });

  it("posts the redeploy.last envelope and preserves failed run results", async () => {
    const result = {
      runId: "run-2",
      commit: null,
      status: "failed",
      logs: "redeploy failed\n",
    } as const;
    const { fetchImpl, requests } = mockFetch(() => jsonResponse(result));

    await expect(execute(graph.PublicGraph.redeploy.last(), { fetchImpl })).resolves.toEqual(
      result,
    );

    const body = requests[0]?.init?.body;
    expect(typeof body).toBe("string");
    expect(JSON.parse(body as string)).toEqual({
      path: ["PublicGraph", "redeploy", "last"],
      args: [],
    });
  });

  it("posts deploy list and run log envelopes", async () => {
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

    await expect(
      execute(graph.PublicGraph.deploys.list(), { fetchImpl: listMock.fetchImpl }),
    ).resolves.toEqual(summaries);
    expect(JSON.parse(listMock.requests[0]?.init?.body as string)).toEqual({
      path: ["PublicGraph", "deploys", "list"],
      args: [],
    });

    const run = {
      ...summaries[0],
      status: "success",
      finishedAt: "2026-01-02T10:00:05.000Z",
      logs: "deploy output\n",
    } as const;
    const getMock = mockFetch(() => jsonResponse(run));

    await expect(
      execute(graph.PublicGraph.deploys.get(summaries[0].runId), {
        fetchImpl: getMock.fetchImpl,
      }),
    ).resolves.toEqual(run);
    expect(JSON.parse(getMock.requests[0]?.init?.body as string)).toEqual({
      path: ["PublicGraph", "deploys", "get"],
      args: [summaries[0].runId],
    });
  });

  it("normalizes JSON error responses into ApiError", async () => {
    const { fetchImpl } = mockFetch(() =>
      jsonResponse({ error: 'service "ghost" not found' }, 404),
    );

    await expect(
      execute(graph.PublicGraph.services.remove("ghost"), { fetchImpl }),
    ).rejects.toMatchObject({
      name: "ApiError",
      message: 'service "ghost" not found',
      status: 404,
    });
  });

  it("handles non-JSON error responses with a status-based message", async () => {
    const { fetchImpl } = mockFetch(
      () => new Response("Bad gateway", { status: 502, statusText: "Bad Gateway" }),
    );

    const error = await execute(graph.PublicGraph.services.list(), { fetchImpl }).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 502 });
    expect((error as ApiError).message).toContain("502");
  });

  it("rejects successful non-JSON and empty responses", async () => {
    const nonJson = mockFetch(() => new Response("<html>proxy error</html>", { status: 200 }));
    await expect(
      execute(graph.PublicGraph.services.list(), { fetchImpl: nonJson.fetchImpl }),
    ).rejects.toThrow(/not valid JSON/);

    const empty = mockFetch(() => new Response("", { status: 200 }));
    await expect(
      execute(graph.PublicGraph.services.list(), { fetchImpl: empty.fetchImpl }),
    ).rejects.toThrow(/empty response/);
  });

  it("normalizes network failures but propagates aborts", async () => {
    const network = mockFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    await expect(
      execute(graph.PublicGraph.services.list(), { fetchImpl: network.fetchImpl }),
    ).rejects.toMatchObject({
      name: "ApiError",
      message: expect.stringMatching(/Could not reach/),
      status: null,
    });

    const abort = new DOMException("The operation was aborted", "AbortError");
    const aborted = mockFetch(() => {
      throw abort;
    });
    const caught = await execute(graph.PublicGraph.services.list(), {
      fetchImpl: aborted.fetchImpl,
    }).catch((error: unknown) => error);
    expect(caught).toBe(abort);
  });
});
