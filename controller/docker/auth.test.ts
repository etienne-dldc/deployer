import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
