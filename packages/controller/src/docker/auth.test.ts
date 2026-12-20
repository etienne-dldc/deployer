import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDockerAuthStore, findDockerAuth, parseDockerAuthConfig } from "./auth.ts";

function basicAuth(username: string, password: string): string {
  return Buffer.from(`${username}:${password}`).toString("base64");
}

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("Docker registry auth", () => {
  it("parses auth, username/password and token entries", () => {
    const entries = parseDockerAuthConfig(
      JSON.stringify({
        auths: {
          "ghcr.io": { auth: basicAuth("gh-user", "gh-pass") },
          "https://index.docker.io/v1/": {
            username: "hub-user",
            password: "hub-pass",
          },
          "registry.example.com": {
            username: "ignored",
            securitytoken: "ignored",
            identitytoken: "identity-token",
          },
          "empty.example.com": {},
        },
      }),
    );

    expect(entries).toEqual([
      {
        key: "ghcr.io",
        serverAddress: "ghcr.io",
        auth: { username: "gh-user", password: "gh-pass", serveraddress: "ghcr.io" },
      },
      {
        key: "docker.io",
        serverAddress: "https://index.docker.io/v1/",
        auth: {
          username: "hub-user",
          password: "hub-pass",
          serveraddress: "https://index.docker.io/v1/",
        },
      },
      {
        key: "registry.example.com",
        serverAddress: "registry.example.com",
        auth: { identitytoken: "identity-token", serveraddress: "registry.example.com" },
      },
    ]);
  });

  it("matches registry keys with or without scheme and trailing slash", () => {
    const entries = parseDockerAuthConfig(
      JSON.stringify({
        auths: {
          "https://ghcr.io/": { auth: basicAuth("gh-user", "gh-pass") },
          "http://localhost:5000": { username: "local", password: "local-pass" },
        },
      }),
    );

    expect(findDockerAuth(entries, "ghcr.io/etienne-dldc/app:latest")).toEqual({
      username: "gh-user",
      password: "gh-pass",
      serveraddress: "https://ghcr.io/",
    });
    expect(findDockerAuth(entries, "ghcr.io/etienne-dldc/app@sha256:abc")).toMatchObject({
      username: "gh-user",
    });
    expect(findDockerAuth(entries, "localhost:5000/team/app:v1")).toMatchObject({
      username: "local",
      serveraddress: "http://localhost:5000",
    });
    expect(findDockerAuth(entries, "nginx:latest")).toBeUndefined();
  });

  it("matches Docker Hub short names against the legacy index key", () => {
    const entries = parseDockerAuthConfig(
      JSON.stringify({
        auths: {
          "https://index.docker.io/v1/": { username: "hub-user", password: "hub-pass" },
        },
      }),
    );

    expect(findDockerAuth(entries, "nginx:latest")).toMatchObject({ username: "hub-user" });
    expect(findDockerAuth(entries, "docker.io/library/nginx")).toMatchObject({
      username: "hub-user",
    });
    expect(findDockerAuth(entries, "ghcr.io/foo/bar")).toBeUndefined();
  });

  it("matches host/path keys by repository prefix and prefers the most specific", () => {
    const entries = parseDockerAuthConfig(
      JSON.stringify({
        auths: {
          "rg.fr-par.scw.cloud": { username: "host", password: "host-pass" },
          "https://rg.fr-par.scw.cloud/namespace-dldc-prod/": {
            username: "namespace",
            password: "namespace-pass",
          },
        },
      }),
    );

    expect(
      findDockerAuth(entries, "rg.fr-par.scw.cloud/namespace-dldc-prod/etienne-dldc/app:latest"),
    ).toMatchObject({ username: "namespace" });
    expect(findDockerAuth(entries, "rg.fr-par.scw.cloud/namespace-other/app:latest")).toMatchObject(
      { username: "host" },
    );
    expect(findDockerAuth(entries, "rg.fr-par.scw.cloud/namespace-dldc-prod")).toMatchObject({
      username: "namespace",
    });
  });

  it("reads credentials from a Docker config file and tolerates missing or invalid files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "deployer-docker-auth-"));
    directories.push(directory);
    const path = join(directory, "config.json");

    const missing = createDockerAuthStore(path);
    expect(missing.authForImage("nginx:latest")).toBeUndefined();

    await writeFile(path, "{not json");
    expect(missing.authForImage("nginx:latest")).toBeUndefined();

    await writeFile(
      path,
      JSON.stringify({
        auths: {
          "ghcr.io": { auth: basicAuth("gh-user", "gh-pass") },
        },
      }),
    );
    expect(missing.authForImage("ghcr.io/etienne-dldc/app:latest")).toEqual({
      username: "gh-user",
      password: "gh-pass",
      serveraddress: "ghcr.io",
    });
    expect(missing.authForImage("nginx:latest")).toBeUndefined();
  });

  it("matches runtime credentials by normalized host, path and identity token", async () => {
    const directory = await mkdtemp(join(tmpdir(), "deployer-docker-auth-"));
    directories.push(directory);
    const store = createDockerAuthStore(join(directory, "config.json"));

    store.authenticate("https://ghcr.io/", { username: "runtime-user", password: "runtime-pass" });
    expect(store.authForImage("ghcr.io/team/app:latest")).toEqual({
      username: "runtime-user",
      password: "runtime-pass",
      serveraddress: "https://ghcr.io/",
    });

    store.authenticate("https://index.docker.io/v1/", { identityToken: "hub-token" });
    expect(store.authForImage("nginx:latest")).toEqual({
      identitytoken: "hub-token",
      serveraddress: "https://index.docker.io/v1/",
    });

    store.authenticate("rg.fr-par.scw.cloud", { username: "host", password: "host-pass" });
    store.authenticate("rg.fr-par.scw.cloud/namespace-dldc-prod/", {
      username: "namespace",
      password: "namespace-pass",
    });
    expect(
      store.authForImage("rg.fr-par.scw.cloud/namespace-dldc-prod/etienne-dldc/app:latest"),
    ).toMatchObject({ username: "namespace" });
    expect(store.authForImage("rg.fr-par.scw.cloud/namespace-other/app:latest")).toMatchObject({
      username: "host",
    });

    store.authenticate("rg.fr-par.scw.cloud/namespace-dldc-prod", {
      identityToken: "replacement-token",
    });
    expect(
      store.authForImage("rg.fr-par.scw.cloud/namespace-dldc-prod/etienne-dldc/app:latest"),
    ).toEqual({
      identitytoken: "replacement-token",
      serveraddress: "rg.fr-par.scw.cloud/namespace-dldc-prod",
    });
  });

  it("overlays runtime credentials on the Docker config file with most-specific matching", async () => {
    const directory = await mkdtemp(join(tmpdir(), "deployer-docker-auth-"));
    directories.push(directory);
    const path = join(directory, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        auths: {
          "ghcr.io": { username: "file-gh", password: "file-gh-pass" },
          "https://index.docker.io/v1/": { username: "file-hub", password: "file-hub-pass" },
          "rg.fr-par.scw.cloud/namespace-dldc-prod": {
            username: "file-namespace",
            password: "file-namespace-pass",
          },
        },
      }),
    );
    const store = createDockerAuthStore(path);

    // Same normalized key: runtime overrides the file.
    store.authenticate("ghcr.io", { username: "runtime-gh", password: "runtime-gh-pass" });
    expect(store.authForImage("ghcr.io/etienne-dldc/app:latest")).toEqual({
      username: "runtime-gh",
      password: "runtime-gh-pass",
      serveraddress: "ghcr.io",
    });

    // File remains the fallback for keys not registered at runtime.
    expect(store.authForImage("nginx:latest")).toEqual({
      username: "file-hub",
      password: "file-hub-pass",
      serveraddress: "https://index.docker.io/v1/",
    });

    // Complement: runtime host key covers repositories absent from the file.
    store.authenticate("localhost:5000", { username: "local", password: "local-pass" });
    expect(store.authForImage("localhost:5000/team/app:v1")).toEqual({
      username: "local",
      password: "local-pass",
      serveraddress: "localhost:5000",
    });

    // Most-specific matching still applies across the merged entries.
    store.authenticate("rg.fr-par.scw.cloud", {
      username: "runtime-host",
      password: "runtime-host-pass",
    });
    expect(
      store.authForImage("rg.fr-par.scw.cloud/namespace-dldc-prod/etienne-dldc/app:latest"),
    ).toMatchObject({ username: "file-namespace" });
    expect(store.authForImage("rg.fr-par.scw.cloud/namespace-other/app:latest")).toMatchObject({
      username: "runtime-host",
    });

    // Runtime same-key path entry overrides the file path entry.
    store.authenticate("rg.fr-par.scw.cloud/namespace-dldc-prod/", {
      username: "runtime-namespace",
      password: "runtime-namespace-pass",
    });
    expect(
      store.authForImage("rg.fr-par.scw.cloud/namespace-dldc-prod/etienne-dldc/app:latest"),
    ).toMatchObject({ username: "runtime-namespace" });
  });

  it("keeps runtime credentials in memory and never writes the Docker config", async () => {
    const directory = await mkdtemp(join(tmpdir(), "deployer-docker-auth-"));
    directories.push(directory);

    const missingPath = join(directory, "missing.json");
    const missingStore = createDockerAuthStore(missingPath);
    missingStore.authenticate("ghcr.io", { username: "runtime", password: "runtime-pass" });
    expect(missingStore.authForImage("ghcr.io/team/app")).toMatchObject({ username: "runtime" });
    await expect(stat(missingPath)).rejects.toMatchObject({ code: "ENOENT" });

    const path = join(directory, "config.json");
    const original = JSON.stringify({
      auths: {
        "registry.example.com": { username: "file-user", password: "file-pass" },
      },
    });
    await writeFile(path, original);
    const store = createDockerAuthStore(path);
    store.authenticate("ghcr.io", { username: "runtime", password: "runtime-pass" });
    await expect(readFile(path, "utf8")).resolves.toBe(original);
  });

  it("validates runtime credentials without leaking secrets", async () => {
    const store = createDockerAuthStore("/unused/docker-config.json");
    const cases: Array<{ server: unknown; credentials: unknown; secrets: string[] }> = [
      {
        server: "",
        credentials: { username: "secret-user", password: "secret-pass" },
        secrets: ["secret-user", "secret-pass"],
      },
      {
        server: "   ",
        credentials: { username: "secret-user", password: "secret-pass" },
        secrets: ["secret-user", "secret-pass"],
      },
      {
        server: "ghcr.io",
        credentials: {},
        secrets: [],
      },
      {
        server: "ghcr.io",
        credentials: { username: "secret-user" },
        secrets: ["secret-user"],
      },
      {
        server: "ghcr.io",
        credentials: { password: "secret-pass" },
        secrets: ["secret-pass"],
      },
      {
        server: "ghcr.io",
        credentials: { username: "secret-user", password: "" },
        secrets: ["secret-user"],
      },
      {
        server: "ghcr.io",
        credentials: { identityToken: "" },
        secrets: [],
      },
      {
        server: "ghcr.io",
        credentials: null,
        secrets: [],
      },
      {
        server: 42,
        credentials: { identityToken: "secret-identity" },
        secrets: ["secret-identity"],
      },
    ];

    for (const testCase of cases) {
      let message = "";
      try {
        store.authenticate(testCase.server as string, testCase.credentials as never);
        throw new Error("expected authenticate to reject");
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/registry/);
      for (const secret of testCase.secrets) {
        expect(message).not.toContain(secret);
      }
    }

    store.authenticate("ghcr.io", { identityToken: "valid-identity-token" });
    expect(store.authForImage("ghcr.io/team/app")).toEqual({
      identitytoken: "valid-identity-token",
      serveraddress: "ghcr.io",
    });
  });

  it("ignores malformed entries and image references", () => {
    const entries = parseDockerAuthConfig(
      JSON.stringify({
        auths: {
          "bad-auth.example.com": { auth: "not-base64-without-colon" },
          "bad-json.example.com": "nope",
          "good.example.com": { username: "user", password: "pass" },
        },
      }),
    );

    expect(entries).toHaveLength(1);
    expect(findDockerAuth(entries, "")).toBeUndefined();
    expect(findDockerAuth(entries, "   ")).toBeUndefined();
    expect(findDockerAuth(entries, 42 as unknown as string)).toBeUndefined();
  });
});
