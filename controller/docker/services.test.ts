import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import type { ServiceConfig } from "../../sdk/graph.ts";
import { createServiceManager, ServiceVersionConflictError } from "./services.ts";

const config: ServiceConfig = { image: "nginx", replicas: 1 };

function dockerError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode, json: { message } });
}

interface FakeOptions {
  inspect?: () => unknown;
  update?: () => unknown;
  remove?: () => unknown;
  create?: () => unknown;
  listServices?: () => unknown[];
  tasks?: unknown[];
  onUpdate?: (options: unknown) => void;
}

function fakeDocker(options: FakeOptions = {}): Docker {
  const docker = {
    getService: () => ({
      inspect: async () => {
        if (options.inspect) return await options.inspect();
        return { Spec: {}, Version: { Index: 3 } };
      },
      update: async (updateOptions: unknown) => {
        options.onUpdate?.(updateOptions);
        return options.update ? await options.update() : {};
      },
      remove: async () => (options.remove ? await options.remove() : {}),
    }),
    createService: async () => (options.create ? await options.create() : {}),
    listServices: async () => options.listServices?.() ?? [],
    listTasks: async () => options.tasks ?? [],
  };

  return docker as unknown as Docker;
}

describe("createServiceManager", () => {
  it("returns null when the service is missing", async () => {
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => {
          throw dockerError(404, "service web not found");
        },
      }),
    );

    await expect(manager.inspect("web")).resolves.toBeNull();
  });

  it("returns the live config and version", async () => {
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({
          Spec: {
            TaskTemplate: { ContainerSpec: { Image: "nginx" } },
            Mode: { Replicated: { Replicas: 2 } },
          },
          Version: { Index: 12 },
        }),
      }),
    );

    await expect(manager.inspect("web")).resolves.toEqual({
      name: "web",
      config: { image: "nginx", replicas: 2 },
      version: 12,
    });
  });

  it("uses the spec name when listing services", async () => {
    const manager = createServiceManager(
      fakeDocker({
        listServices: () => [
          {
            Spec: {
              Name: "api",
              TaskTemplate: { ContainerSpec: { Image: "nginx" } },
              Mode: { Replicated: { Replicas: 1 } },
            },
            Version: { Index: 5 },
          },
        ],
      }),
    );

    await expect(manager.list()).resolves.toEqual([
      {
        name: "api",
        config: { image: "nginx", replicas: 1 },
        version: 5,
      },
    ]);
  });

  it("re-inspects after create to return the new version", async () => {
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({
          Spec: {
            TaskTemplate: { ContainerSpec: { Image: "nginx" } },
            Mode: { Replicated: { Replicas: 1 } },
          },
          Version: { Index: 4 },
        }),
      }),
    );

    await expect(manager.create("web", config)).resolves.toEqual({ version: 4 });
  });

  it("maps Docker's out-of-sequence error to a version conflict", async () => {
    const manager = createServiceManager(
      fakeDocker({
        update: () => {
          throw dockerError(500, "rpc error: update out of sequence");
        },
      }),
    );

    await expect(manager.update("web", config, 2)).rejects.toBeInstanceOf(
      ServiceVersionConflictError,
    );
  });

  it("sends the service name in the update body", async () => {
    let body: unknown;
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({
          Spec: {
            TaskTemplate: { ContainerSpec: { Image: "nginx" } },
            Mode: { Replicated: { Replicas: 1 } },
          },
          Version: { Index: 8 },
        }),
        onUpdate: (options) => {
          body = options;
        },
      }),
    );

    await manager.update("web", config, 7);

    expect(body).toMatchObject({ Name: "web", version: 7 });
  });

  it("treats removing a missing service as success", async () => {
    const manager = createServiceManager(
      fakeDocker({
        remove: () => {
          throw dockerError(404, "service web not found");
        },
        inspect: () => {
          throw dockerError(404, "service web not found");
        },
      }),
    );

    await expect(manager.remove("web")).resolves.toBeNull();
  });

  it("resolves convergence once every task is running", async () => {
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({
          Spec: {
            TaskTemplate: { ContainerSpec: { Image: "nginx" } },
            Mode: { Replicated: { Replicas: 2 } },
          },
          Version: { Index: 1 },
        }),
        tasks: [{ Status: { State: "running" } }, { Status: { State: "running" } }],
      }),
    );

    await expect(manager.serviceConverged("web", 0)).resolves.toBeNull();
  });

  it("reports the surviving tasks when convergence times out", async () => {
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({
          Spec: {
            TaskTemplate: { ContainerSpec: { Image: "nginx" } },
            Mode: { Replicated: { Replicas: 2 } },
          },
          Version: { Index: 1 },
        }),
        tasks: [{ Status: { State: "running" } }, { Status: { State: "pending" } }],
      }),
    );

    await expect(manager.serviceConverged("web", 0)).rejects.toThrow(
      /did not converge.*running 1\/2/,
    );
  });
});
