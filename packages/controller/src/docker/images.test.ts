import { Readable } from "node:stream";
import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { createImageManager, pruneUnusedImages } from "./images.ts";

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

describe("pruneUnusedImages", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = new Date("2026-04-01T00:00:00.000Z");
  const oldSeconds = (now.getTime() - 10 * DAY) / 1000;
  const newSeconds = (now.getTime() - 1 * DAY) / 1000;

  function pruneFake(options: {
    images: {
      Id: string;
      RepoTags?: string[];
      RepoDigests?: string[];
      Created: number;
    }[];
    containers?: { Image?: string; ImageID?: string }[];
    services?: {
      Spec?: { TaskTemplate?: { ContainerSpec?: { Image?: string } } };
      PreviousSpec?: { TaskTemplate?: { ContainerSpec?: { Image?: string } } };
    }[];
    controllerInspect?: () => unknown;
    remove?: (ref: string, removeOptions: unknown) => unknown;
    listContainers?: () => unknown[];
    listServices?: () => unknown[];
  }) {
    const removals: { ref: string; options: unknown }[] = [];
    const logs: string[] = [];
    const docker = {
      listImages: async () => options.images,
      listContainers: async () => options.listContainers?.() ?? options.containers ?? [],
      listServices: async () => options.listServices?.() ?? options.services ?? [],
      getImage: (ref: string) => ({
        inspect: async () => ({}),
        remove: async (removeOptions: unknown) => {
          removals.push({ ref, options: removeOptions });
          if (options.remove) return await options.remove(ref, removeOptions);
          return {};
        },
      }),
      getContainer: () => ({
        inspect: async () => {
          if (options.controllerInspect) return await options.controllerInspect();
          throw dockerError(404, "no such container");
        },
      }),
    };
    return {
      docker: docker as unknown as Docker,
      removals,
      logs,
      run: (pruneOptions: Parameters<typeof pruneUnusedImages>[1] = {}) =>
        pruneUnusedImages(docker as unknown as Docker, {
          now,
          log: (message) => logs.push(message),
          ...pruneOptions,
        }),
    };
  }

  it("protects containers, current and previous service images, runner and controller images", async () => {
    const fake = pruneFake({
      images: [
        { Id: "sha256:container-id", RepoTags: ["container:latest"], Created: oldSeconds },
        { Id: "sha256:prev-id", RepoTags: ["prev:latest"], Created: oldSeconds },
        { Id: "sha256:service-id", RepoDigests: ["svc@sha256:svc"], Created: oldSeconds },
        { Id: "sha256:runner-id", RepoTags: ["runner:latest"], Created: oldSeconds },
        { Id: "sha256:controller-id", RepoTags: ["controller:latest"], Created: oldSeconds },
        { Id: "sha256:explicit-id", RepoTags: ["explicit:latest"], Created: oldSeconds },
        { Id: "sha256:unused-id", RepoTags: ["old/unused:latest"], Created: oldSeconds },
      ],
      containers: [{ Image: "container:latest", ImageID: "sha256:container-id" }],
      services: [
        {
          Spec: {
            TaskTemplate: { ContainerSpec: { Image: "svc@sha256:svc" } },
          },
          PreviousSpec: {
            TaskTemplate: { ContainerSpec: { Image: "prev:latest" } },
          },
        },
      ],
      controllerInspect: () => ({
        Config: { Image: "controller:latest" },
        Image: "sha256:controller-id",
      }),
    });

    const result = await fake.run({
      runnerImage: "runner:latest",
      controllerContainer: "deployer-controller",
      protectedImages: ["explicit:latest"],
    });
    expect(result.scanned).toBe(7);
    expect(result.protected).toBe(6);
    expect(result.skippedRecent).toBe(0);
    expect(result.removed).toBe(1);
    expect(result.failed).toBe(0);
    expect(fake.removals.map((removal) => removal.ref)).toEqual([
      "old/unused:latest",
      "sha256:unused-id",
    ]);
    expect(
      fake.removals.every((removal) => (removal.options as { force?: boolean }).force === false),
    ).toBe(true);
  });

  it("skips images newer than the prune age", async () => {
    const fake = pruneFake({
      images: [
        { Id: "sha256:recent-id", RepoTags: ["recent:latest"], Created: newSeconds },
        { Id: "sha256:old-id", RepoTags: ["old:latest"], Created: oldSeconds },
      ],
    });
    const result = await fake.run({ maxAgeDays: 7 });
    expect(result.skippedRecent).toBe(1);
    expect(result.removed).toBe(1);
    expect(fake.removals[0]?.ref).toBe("old:latest");
  });

  it("removes every tag of an old multi-tag image safely and collects failures", async () => {
    const fake = pruneFake({
      images: [
        { Id: "sha256:multi", RepoTags: ["a:1", "b:2"], Created: oldSeconds },
        { Id: "sha256:fail", RepoTags: ["fail:1"], Created: oldSeconds },
      ],
      remove: (ref) => {
        if (ref === "fail:1" || ref === "sha256:fail") {
          throw new Error("image is in use");
        }
        if (ref === "sha256:multi" || ref === "sha256:fail") {
          throw dockerError(404, "no such image");
        }
        return {};
      },
    });

    const result = await fake.run();
    expect(result.removed).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.errors.join("\n")).toContain("image is in use");
    expect(fake.logs.join("\n")).toContain("image is in use");
    expect(fake.removals.map((removal) => removal.ref)).toEqual([
      "a:1",
      "b:2",
      "sha256:multi",
      "fail:1",
      "sha256:fail",
    ]);
  });

  it("removes nothing when protection queries fail", async () => {
    const fake = pruneFake({
      images: [{ Id: "sha256:old", RepoTags: ["old:latest"], Created: oldSeconds }],
      listContainers: () => {
        throw new Error("docker unavailable");
      },
    });
    const result = await fake.run();
    expect(result.removed).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.errors.join("\n")).toContain("cannot list containers");
    expect(fake.removals).toEqual([]);
  });

  it("is exposed on the image manager with configured protections", async () => {
    const fake = pruneFake({
      images: [
        { Id: "sha256:runner", RepoTags: ["runner:1"], Created: oldSeconds },
        { Id: "sha256:unused", RepoTags: ["unused:1"], Created: oldSeconds },
      ],
    });
    const manager = createImageManager(fake.docker, { runnerImage: "runner:1" });
    const result = await manager.pruneUnused({ now, log: () => undefined });
    expect(result.protected).toBe(1);
    expect(result.removed).toBe(1);
  });
});
