import { Readable } from "node:stream";
import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { createImageManager } from "./images.ts";

function dockerError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode, json: { message } });
}

interface FakeImageOptions {
  pull: (...args: never[]) => unknown;
  inspect?: () => unknown;
}

function fakeDocker(options: FakeImageOptions) {
  const inspected: string[] = [];
  const docker = {
    pull: options.pull,
    getImage: (name: string) => ({
      inspect: async () => {
        inspected.push(name);
        return options.inspect ? await options.inspect() : { RepoDigests: [] };
      },
    }),
  };

  return { docker: docker as unknown as Docker, inspected };
}

function progressStream(events: (string | Record<string, unknown>)[]): Readable {
  return Readable.from(
    events.map((event) => `${typeof event === "string" ? event : JSON.stringify(event)}\n`),
  );
}

function inspectReturning(RepoDigests: string[] | undefined) {
  return () => ({ RepoDigests });
}

describe("createImageManager", () => {
  it("pulls a tag and returns the matching repo digest", async () => {
    const pulled: string[] = [];
    const stream = progressStream([
      { status: "Pulling from etienne-dldc/caddy-image", id: "latest" },
      { status: "Status: Downloaded newer image for ghcr.io/etienne-dldc/caddy-image:latest" },
    ]);
    const fake = fakeDocker({
      pull: async (ref: string) => {
        pulled.push(ref);
        return stream;
      },
      inspect: inspectReturning([
        "ghcr.io/other/image@sha256:other",
        "ghcr.io/etienne-dldc/caddy-image@sha256:abc123",
      ]),
    });

    const manager = createImageManager(fake.docker);
    const ref = "ghcr.io/etienne-dldc/caddy-image:latest";
    await expect(manager.resolve(ref)).resolves.toBe(
      "ghcr.io/etienne-dldc/caddy-image@sha256:abc123",
    );
    expect(pulled).toEqual([ref]);
    expect(fake.inspected).toEqual([ref]);
  });

  it("forwards matching registry auth to docker.pull", async () => {
    const auth = { username: "user", password: "secret", serveraddress: "ghcr.io" };
    const calls: { ref: string; options: unknown; auth: unknown }[] = [];
    const fake = fakeDocker({
      pull: async (ref: string, options: unknown, _callback: unknown, pullAuth: unknown) => {
        calls.push({ ref, options, auth: pullAuth });
        return progressStream([{ status: "ok" }]);
      },
      inspect: inspectReturning(["ghcr.io/etienne-dldc/app@sha256:abc", "nginx@sha256:def"]),
    });
    const dockerAuth = {
      authForImage: (image: string) => (image.startsWith("ghcr.io/") ? auth : undefined),
      authenticate: () => undefined,
    };
    const manager = createImageManager(fake.docker, { dockerAuth });

    await expect(manager.resolve("ghcr.io/etienne-dldc/app:latest")).resolves.toBe(
      "ghcr.io/etienne-dldc/app@sha256:abc",
    );
    expect(calls).toEqual([{ ref: "ghcr.io/etienne-dldc/app:latest", options: {}, auth }]);

    await expect(manager.resolve("nginx:latest")).resolves.toBe("nginx@sha256:def");
    expect(calls[1]).toEqual({
      ref: "nginx:latest",
      options: {},
      auth: undefined,
    });
  });

  it("supports callback-style docker.pull with options", async () => {
    const pulled: string[] = [];
    const stream = progressStream([{ status: "ok" }]);
    const fake = fakeDocker({
      pull: (
        ref: string,
        _options: unknown,
        callback: (error: unknown, stream: unknown) => void,
      ) => {
        pulled.push(ref);
        callback(null, stream);
      },
      inspect: inspectReturning(["nginx@sha256:abc"]),
    });

    await expect(createImageManager(fake.docker).resolve("nginx:1.27")).resolves.toBe(
      "nginx@sha256:abc",
    );
    expect(pulled).toEqual(["nginx:1.27"]);
  });

  it("supports two-argument callback-style docker.pull", async () => {
    const stream = progressStream([{ status: "ok" }]);
    const fake = fakeDocker({
      pull: (ref: string, callback: (error: unknown, stream: unknown) => void) => {
        callback(null, stream);
      },
      inspect: inspectReturning(["nginx@sha256:abc"]),
    });

    await expect(createImageManager(fake.docker).resolve("nginx:latest")).resolves.toBe(
      "nginx@sha256:abc",
    );
  });

  it("normalizes digest references after pulling them", async () => {
    const pulled: string[] = [];
    const stream = progressStream([{ status: "ok" }]);
    const fake = fakeDocker({
      pull: async (ref: string) => {
        pulled.push(ref);
        return stream;
      },
      inspect: () => {
        throw new Error("inspect should not be needed for digest refs");
      },
    });

    const manager = createImageManager(fake.docker);
    await expect(manager.resolve("ghcr.io/foo/bar:v1@sha256:deadbeef")).resolves.toBe(
      "ghcr.io/foo/bar@sha256:deadbeef",
    );
    expect(pulled).toEqual(["ghcr.io/foo/bar:v1@sha256:deadbeef"]);

    const registry = fakeDocker({
      pull: async () => progressStream([{ status: "ok" }]),
    });
    await expect(
      createImageManager(registry.docker).resolve("localhost:5000/foo/bar@sha256:cafe"),
    ).resolves.toBe("localhost:5000/foo/bar@sha256:cafe");
  });

  it("matches Docker Hub short names against normalized RepoDigests", async () => {
    const cases: { ref: string; repoDigests: string[]; expected: string }[] = [
      { ref: "nginx", repoDigests: ["nginx@sha256:exact"], expected: "nginx@sha256:exact" },
      {
        ref: "nginx:1.27",
        repoDigests: ["docker.io/library/nginx@sha256:library"],
        expected: "nginx@sha256:library",
      },
      {
        ref: "nginx:1.27",
        repoDigests: ["docker.io/nginx@sha256:short"],
        expected: "nginx@sha256:short",
      },
      {
        ref: "nginx:latest",
        repoDigests: ["docker.io/library/nginx@sha256:aaa", "nginx@sha256:zzz"],
        expected: "nginx@sha256:zzz",
      },
      {
        ref: "docker.io/library/nginx:latest",
        repoDigests: ["nginx@sha256:short"],
        expected: "docker.io/library/nginx@sha256:short",
      },
    ];

    for (const testCase of cases) {
      const fake = fakeDocker({
        pull: async () => progressStream([{ status: "ok" }]),
        inspect: inspectReturning(testCase.repoDigests),
      });
      await expect(createImageManager(fake.docker).resolve(testCase.ref)).resolves.toBe(
        testCase.expected,
      );
    }
  });

  it("sorts matching RepoDigests deterministically", async () => {
    const fake = fakeDocker({
      pull: async () => progressStream([{ status: "ok" }]),
      inspect: inspectReturning([
        "ghcr.io/foo/bar@sha256:bbb",
        "ghcr.io/foo/bar@sha256:aaa",
        "ghcr.io/other/bar@sha256:ccc",
      ]),
    });

    await expect(createImageManager(fake.docker).resolve("ghcr.io/foo/bar:latest")).resolves.toBe(
      "ghcr.io/foo/bar@sha256:aaa",
    );
  });

  it("rejects when the pulled image has no matching repo digest", async () => {
    const fake = fakeDocker({
      pull: async () => progressStream([{ status: "ok" }]),
      inspect: inspectReturning(["ghcr.io/other/image@sha256:abc"]),
    });

    await expect(createImageManager(fake.docker).resolve("ghcr.io/foo/bar:latest")).rejects.toThrow(
      /ghcr\.io\/foo\/bar:latest[\s\S]*no repo digest/,
    );

    const missing = fakeDocker({
      pull: async () => progressStream([{ status: "ok" }]),
      inspect: () => ({}),
    });
    await expect(createImageManager(missing.docker).resolve("nginx:latest")).rejects.toThrow(
      /no repo digest after pull/,
    );
  });

  it("rejects error JSON messages in the pull stream", async () => {
    const stream = Readable.from([
      '{"status":"Pulling"}\n{"errorDetail":{"message":"mani',
      'fest unknown"},"error":"manifest unknown"}\n',
    ]);
    const fake = fakeDocker({
      pull: async () => stream,
      inspect: inspectReturning(["ghcr.io/foo/bar@sha256:abc"]),
    });

    await expect(createImageManager(fake.docker).resolve("ghcr.io/foo/bar:latest")).rejects.toThrow(
      /failed to pull image "ghcr\.io\/foo\/bar:latest"[\s\S]*manifest unknown/,
    );
    expect(fake.inspected).toEqual([]);

    const plainError = fakeDocker({
      pull: async () => progressStream([{ error: "unauthorized: authentication required" }]),
      inspect: inspectReturning(["nginx@sha256:abc"]),
    });
    await expect(createImageManager(plainError.docker).resolve("nginx:latest")).rejects.toThrow(
      /failed to pull image "nginx:latest"[\s\S]*unauthorized/,
    );
  });

  it("rejects stream errors and non-2xx pull failures with the ref", async () => {
    const stream = new Readable({ read() {} });
    setTimeout(() => stream.destroy(new Error("socket hang up")), 0);
    const streamFake = fakeDocker({
      pull: async () => stream,
      inspect: inspectReturning(["nginx@sha256:abc"]),
    });
    await expect(createImageManager(streamFake.docker).resolve("nginx:latest")).rejects.toThrow(
      /failed to pull image "nginx:latest"[\s\S]*socket hang up/,
    );

    const rejected = fakeDocker({
      pull: async () => {
        throw dockerError(500, "registry unavailable");
      },
    });
    await expect(createImageManager(rejected.docker).resolve("nginx:latest")).rejects.toThrow(
      /failed to pull image "nginx:latest"[\s\S]*registry unavailable/,
    );

    const callbackError = fakeDocker({
      pull: (
        _ref: string,
        _options: unknown,
        callback: (error: unknown, stream: unknown) => void,
      ) => {
        callback(dockerError(500, "pull denied"), null);
      },
    });
    await expect(createImageManager(callbackError.docker).resolve("nginx:latest")).rejects.toThrow(
      /failed to pull image "nginx:latest"[\s\S]*pull denied/,
    );
  });

  it("rejects null progress streams from either pull style", async () => {
    const promiseNull = fakeDocker({
      pull: async () => null,
    });
    await expect(createImageManager(promiseNull.docker).resolve("nginx:latest")).rejects.toThrow(
      /failed to pull image "nginx:latest"[\s\S]*progress stream/,
    );

    const callbackNull = fakeDocker({
      pull: (
        _ref: string,
        _options: unknown,
        callback: (error: unknown, stream: unknown) => void,
      ) => {
        callback(null, null);
      },
    });
    await expect(createImageManager(callbackNull.docker).resolve("nginx:latest")).rejects.toThrow(
      /failed to pull image "nginx:latest"[\s\S]*progress stream/,
    );
  });

  it("rejects invalid references before pulling", async () => {
    const pulled: string[] = [];
    const fake = fakeDocker({
      pull: async (ref: string) => {
        pulled.push(ref);
        return progressStream([{ status: "ok" }]);
      },
    });
    const manager = createImageManager(fake.docker);

    for (const ref of ["", "   ", "nginx :latest", " nginx", "nginx\tlatest"]) {
      await expect(manager.resolve(ref)).rejects.toThrow(/image reference/);
    }
    await expect(manager.resolve(42 as unknown as string)).rejects.toThrow(/non-empty/);
    expect(pulled).toEqual([]);
  });

  it("wraps inspect failures with the ref", async () => {
    const fake = fakeDocker({
      pull: async () => progressStream([{ status: "ok" }]),
      inspect: () => {
        throw new Error("no such image");
      },
    });

    await expect(createImageManager(fake.docker).resolve("nginx:latest")).rejects.toThrow(
      /failed to inspect image "nginx:latest"[\s\S]*no such image/,
    );
  });
});
