import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import type { DockerAuthStore } from "../docker/auth.ts";
import { createReleaseChecker } from "./registry.ts";

interface RecordedRequest {
  url: string;
  init: RequestInit | undefined;
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify(body), { ...init, headers });
}

function fakeFetch(
  handler: (url: URL, init: RequestInit | undefined, call: number) => Response | Promise<Response>,
) {
  const requests: RecordedRequest[] = [];
  let call = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    requests.push({ url: url.toString(), init });
    call += 1;
    return await handler(url, init, call);
  }) as typeof fetch;
  return { fetchImpl, requests };
}

function authStore(auth: Docker.AuthConfig | undefined): {
  store: DockerAuthStore;
  images: string[];
} {
  const images: string[] = [];
  return {
    images,
    store: {
      authForImage(image) {
        images.push(image);
        return auth;
      },
      authenticate: () => undefined,
    },
  };
}

describe("GHCR release checker", () => {
  it("fetches tags with registry auth and selects the highest exact release", async () => {
    const auth = { username: "gh-user", password: "gh-pass", serveraddress: "ghcr.io" };
    const { store, images } = authStore(auth);
    const { fetchImpl, requests } = fakeFetch((url) => {
      if (url.hostname === "ghcr.io" && url.pathname === "/token") {
        return jsonResponse({ token: "anon-token" });
      }
      if (url.pathname === "/v2/etienne-dldc/deployer/tags/list") {
        const page = url.searchParams.get("page");
        if (page === null) {
          return jsonResponse(
            { tags: ["main", "latest", "0.8", "0.8.0", "0.9.0"] },
            {
              headers: {
                Link: '<https://ghcr.io/v2/etienne-dldc/deployer/tags/list?n=1000&page=2>; rel="next"',
              },
            },
          );
        }
        return jsonResponse({ tags: ["0.10.0", "1.0.0-rc.1", "v2.0.0"] });
      }
      return jsonResponse({ error: "not found" }, { status: 404 });
    });

    const checker = createReleaseChecker({ fetch: fetchImpl, dockerAuth: store });
    await expect(checker.latestRelease()).resolves.toMatchObject({
      latestVersion: "0.10.0",
      checkedAt: expect.any(String),
      error: null,
    });

    expect(images).toEqual(["ghcr.io/etienne-dldc/deployer"]);
    expect(requests).toHaveLength(3);
    expect(requests[0]?.url).toBe(
      "https://ghcr.io/token?service=ghcr.io&scope=repository:etienne-dldc/deployer:pull",
    );
    expect(requests[0]?.init?.headers).toMatchObject({
      Authorization: `Basic ${Buffer.from("gh-user:gh-pass").toString("base64")}`,
    });
    expect(requests[1]?.url).toBe("https://ghcr.io/v2/etienne-dldc/deployer/tags/list?n=1000");
    expect(requests[1]?.init?.headers).toMatchObject({ Authorization: "Bearer anon-token" });
    expect(requests[2]?.url).toBe(
      "https://ghcr.io/v2/etienne-dldc/deployer/tags/list?n=1000&page=2",
    );
  });

  it("caches successful checks until the configured interval expires", async () => {
    let now = 1_000;
    let tags = ["0.8.0", "0.9.0"];
    const { fetchImpl, requests } = fakeFetch((url) => {
      if (url.pathname === "/token") return jsonResponse({ token: "token" });
      return jsonResponse({ tags });
    });

    const checker = createReleaseChecker({
      fetch: fetchImpl,
      now: () => now,
      intervalMs: 5_000,
    });

    await expect(checker.latestRelease()).resolves.toMatchObject({ latestVersion: "0.9.0" });
    expect(requests).toHaveLength(2);

    tags = ["0.8.0", "0.9.0", "0.10.0"];
    await expect(checker.latestRelease()).resolves.toMatchObject({ latestVersion: "0.9.0" });
    expect(requests).toHaveLength(2);

    now += 5_000;
    await expect(checker.latestRelease()).resolves.toMatchObject({ latestVersion: "0.10.0" });
    expect(requests).toHaveLength(4);
  });

  it("deduplicates concurrent checks", async () => {
    let releaseToken: (() => void) | undefined;
    const waitToken = new Promise<void>((resolve) => {
      releaseToken = resolve;
    });
    const { fetchImpl, requests } = fakeFetch(async (url) => {
      if (url.pathname === "/token") {
        await waitToken;
        return jsonResponse({ token: "token" });
      }
      return jsonResponse({ tags: ["0.9.0"] });
    });
    const checker = createReleaseChecker({ fetch: fetchImpl });

    const first = checker.latestRelease();
    const second = checker.latestRelease({ force: true });
    releaseToken?.();
    const results = await Promise.all([first, second]);
    expect(results.map((result) => result.latestVersion)).toEqual(["0.9.0", "0.9.0"]);
    expect(requests).toHaveLength(2);
  });

  it("reports failures and keeps the last successful version while failing", async () => {
    let now = 10_000;
    let fail = false;
    const { fetchImpl, requests } = fakeFetch((url) => {
      if (fail) throw new Error("network down");
      if (url.pathname === "/token") return jsonResponse({ token: "token" });
      return jsonResponse({ tags: ["0.9.0"] });
    });
    const checker = createReleaseChecker({
      fetch: fetchImpl,
      now: () => now,
      intervalMs: 5_000,
    });

    const ok = await checker.latestRelease();
    expect(ok).toMatchObject({ latestVersion: "0.9.0", error: null });
    expect(ok.checkedAt).toBe(new Date(10_000).toISOString());

    fail = true;
    now += 5_000;
    const stale = await checker.latestRelease();
    expect(stale).toMatchObject({
      latestVersion: "0.9.0",
      checkedAt: ok.checkedAt,
      error: expect.stringContaining("could not reach GitHub Container Registry"),
    });
    expect(requests.length).toBeGreaterThan(2);

    const cachedError = await checker.latestRelease();
    expect(cachedError.error).toBe(stale.error);
    expect(requests.length).toBeGreaterThan(2);

    fail = false;
    now += 5_000;
    await expect(checker.latestRelease()).resolves.toMatchObject({
      latestVersion: "0.9.0",
      error: null,
    });
  });

  it("reports authentication and missing repository errors clearly", async () => {
    const unauthorized = createReleaseChecker({
      fetch: fakeFetch(() => jsonResponse({ error: "denied" }, { status: 401 })).fetchImpl,
    });
    await expect(unauthorized.latestRelease()).resolves.toMatchObject({
      latestVersion: null,
      error: expect.stringContaining("authentication failed"),
    });

    const missing = createReleaseChecker({
      fetch: fakeFetch((url) => {
        if (url.pathname === "/token") return jsonResponse({ token: "token" });
        return jsonResponse({ error: "missing" }, { status: 404 });
      }).fetchImpl,
    });
    await expect(missing.latestRelease()).resolves.toMatchObject({
      latestVersion: null,
      error: expect.stringContaining("was not found"),
    });
  });

  it("does not follow tag pagination links to another origin", async () => {
    const { fetchImpl } = fakeFetch((url) => {
      if (url.pathname === "/token") return jsonResponse({ token: "token" });
      return jsonResponse(
        { tags: ["0.9.0"] },
        { headers: { Link: '<https://evil.example/tags?page=2>; rel="next"' } },
      );
    });
    const checker = createReleaseChecker({ fetch: fetchImpl });
    await expect(checker.latestRelease()).resolves.toMatchObject({ latestVersion: "0.9.0" });
  });

  it("accepts registry identity tokens", async () => {
    const { store } = authStore({ identitytoken: "identity-token", serveraddress: "ghcr.io" });
    const requests: RecordedRequest[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const raw =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(raw);
      requests.push({ url: url.toString(), init });
      if (url.pathname === "/token") return jsonResponse({ access_token: "anonymous" });
      return jsonResponse({ tags: ["0.9.0"] });
    }) as typeof fetch;
    const checker = createReleaseChecker({ fetch: fetchImpl, dockerAuth: store });
    await expect(checker.latestRelease()).resolves.toMatchObject({ latestVersion: "0.9.0" });
    expect(requests[0]?.init?.headers).toMatchObject({ Authorization: "Bearer identity-token" });
  });
});
