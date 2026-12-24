import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { StorageValidationError, VolumeInUseError, VolumeNotFoundError } from "./errors.ts";
import { createVolumeManager } from "./volumes.ts";

interface FakeVolume {
  Name?: string;
  Driver?: string;
  CreatedAt?: string | null;
}

interface FakeContainer {
  Id?: string;
  Names?: string[];
  Mounts?: Array<{ Type?: string; Name?: string; Source?: string }>;
}

interface FakeService {
  ID?: string;
  Spec?: {
    Name?: string;
    TaskTemplate?: { ContainerSpec?: { Mounts?: Array<{ Type?: string; Source?: string }> } };
  };
  PreviousSpec?: {
    Name?: string;
    TaskTemplate?: { ContainerSpec?: { Mounts?: Array<{ Type?: string; Source?: string }> } };
  };
}

interface FakeDockerOptions {
  volumes?: FakeVolume[];
  containers?: FakeContainer[];
  services?: FakeService[];
  listVolumesError?: Error;
  listContainersError?: Error;
  listServicesError?: Error;
  removeError?: Error;
  inspectError?: Error;
  labels?: Record<string, Record<string, string>>;
}

function dockerError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode, json: { message } });
}

function fakeDocker(options: FakeDockerOptions = {}) {
  const calls = {
    listVolumes: 0,
    listContainers: 0,
    listServices: 0,
    inspects: [] as string[],
    removes: [] as { name: string; options: unknown }[],
  };
  const docker = {
    listVolumes: async () => {
      calls.listVolumes += 1;
      if (options.listVolumesError !== undefined) throw options.listVolumesError;
      return { Volumes: options.volumes ?? [], Warnings: [] };
    },
    listContainers: async () => {
      calls.listContainers += 1;
      if (options.listContainersError !== undefined) throw options.listContainersError;
      return options.containers ?? [];
    },
    listServices: async () => {
      calls.listServices += 1;
      if (options.listServicesError !== undefined) throw options.listServicesError;
      return options.services ?? [];
    },
    getVolume: (name: string) => ({
      inspect: async () => {
        calls.inspects.push(name);
        if (options.inspectError !== undefined) throw options.inspectError;
        return { Labels: options.labels?.[name] ?? null };
      },
      remove: async (removeOptions: unknown) => {
        calls.removes.push({ name, options: removeOptions });
        if (options.removeError !== undefined) throw options.removeError;
        return {};
      },
    }),
  } as unknown as Docker;
  return { docker, calls };
}

describe("createVolumeManager", () => {
  it("lists volumes with in-use references from containers and current/previous services", async () => {
    const fake = fakeDocker({
      volumes: [
        { Name: "scratch", Driver: "local", CreatedAt: null },
        {
          Name: "pgdata",
          Driver: "local",
          CreatedAt: "2026-01-01T00:00:00Z",
        },
        { Name: "cache", Driver: "", CreatedAt: "2026-02-01T00:00:00Z" },
        { Name: "", Driver: "local" },
      ],
      containers: [
        {
          Id: "c1",
          Names: ["/postgres"],
          Mounts: [
            { Type: "volume", Name: "pgdata", Source: "/var/lib/docker/volumes/pgdata" },
            { Type: "bind", Source: "/src/data/app" },
          ],
        },
        {
          Id: "c2",
          Names: ["/worker", "/alias"],
          Mounts: [{ Type: "volume", Name: "pgdata" }],
        },
        {
          Id: "c3",
          Names: [],
          Mounts: [{ Type: "volume", Name: "cache" }],
        },
      ],
      services: [
        {
          ID: "s1",
          Spec: {
            Name: "db",
            TaskTemplate: {
              ContainerSpec: {
                Mounts: [{ Type: "volume", Source: "pgdata" }],
              },
            },
          },
          PreviousSpec: {
            Name: "db-old",
            TaskTemplate: {
              ContainerSpec: {
                Mounts: [{ Type: "volume", Source: "cache" }],
              },
            },
          },
        },
        {
          ID: "s2",
          Spec: {
            Name: "api",
            TaskTemplate: {
              ContainerSpec: {
                Mounts: [{ Type: "bind", Source: "/src/data/app" }],
              },
            },
          },
        },
      ],
    });
    const manager = createVolumeManager(fake.docker);

    const listed = await manager.listVolumes();
    expect(listed).toEqual([
      {
        name: "cache",
        exists: true,
        driver: "",
        createdAt: "2026-02-01T00:00:00Z",
        inUse: true,
        usedBy: ["container:c3", "service:db-old"],
      },
      {
        name: "pgdata",
        exists: true,
        driver: "local",
        createdAt: "2026-01-01T00:00:00Z",
        inUse: true,
        usedBy: ["container:postgres", "container:worker", "service:db"],
      },
      {
        name: "scratch",
        exists: true,
        driver: "local",
        createdAt: null,
        inUse: false,
        usedBy: [],
      },
    ]);
    expect(fake.calls.listContainers).toBe(1);
    expect(fake.calls.listServices).toBe(1);
    expect(fake.calls.listVolumes).toBe(1);
  });

  it("validates volume names before Docker and dedupes usage queries", async () => {
    const fake = fakeDocker({
      volumes: [{ Name: "pgdata", Driver: "local" }],
    });
    const manager = createVolumeManager(fake.docker);

    await expect(manager.volumeUsage(["pgdata", "missing", "pgdata"])).resolves.toEqual([
      {
        name: "pgdata",
        exists: true,
        driver: "local",
        createdAt: null,
        inUse: false,
        usedBy: [],
      },
      {
        name: "missing",
        exists: false,
        driver: null,
        createdAt: null,
        inUse: false,
        usedBy: [],
      },
    ]);
    expect(fake.calls.listVolumes).toBe(1);

    await expect(manager.volumeUsage([])).resolves.toEqual([]);
    for (const invalid of ["", "../escape", "a/b", "a\0b"]) {
      await expect(manager.volumeUsage([invalid])).rejects.toThrow(StorageValidationError);
    }
    expect(fake.calls.listVolumes).toBe(1);
  });

  it("fails closed when containers or services cannot be listed", async () => {
    const containersFail = fakeDocker({
      volumes: [{ Name: "data" }],
      listContainersError: new Error("docker unavailable"),
    });
    await expect(createVolumeManager(containersFail.docker).listVolumes()).rejects.toThrow(
      /docker unavailable/,
    );
    await expect(createVolumeManager(containersFail.docker).removeVolume("data")).rejects.toThrow(
      /docker unavailable/,
    );
    expect(containersFail.calls.removes).toEqual([]);

    const servicesFail = fakeDocker({
      volumes: [{ Name: "data" }],
      listServicesError: dockerError(409, "swarm not available"),
    });
    await expect(createVolumeManager(servicesFail.docker).volumeUsage(["data"])).rejects.toThrow(
      /swarm not available/,
    );
  });

  it("inspects one volume with labels, usage and not-found/invalid errors", async () => {
    const fake = fakeDocker({
      volumes: [
        { Name: "pgdata", Driver: "local", CreatedAt: "2026-01-01T00:00:00Z" },
        { Name: "scratch", Driver: "", CreatedAt: null },
      ],
      containers: [{ Names: ["/app"], Mounts: [{ Type: "volume", Name: "pgdata" }] }],
      labels: {
        pgdata: { "com.example.role": "db", "com.example.env": "prod", ignored: 42 as never },
      },
    });
    const manager = createVolumeManager(fake.docker);

    await expect(manager.inspectVolume("pgdata")).resolves.toEqual({
      name: "pgdata",
      driver: "local",
      createdAt: "2026-01-01T00:00:00Z",
      labels: [
        { name: "com.example.env", value: "prod" },
        { name: "com.example.role", value: "db" },
      ],
      inUse: true,
      usedBy: ["container:app"],
    });
    expect(fake.calls.inspects).toEqual(["pgdata"]);

    await expect(manager.inspectVolume("scratch")).resolves.toEqual({
      name: "scratch",
      driver: "",
      createdAt: null,
      labels: [],
      inUse: false,
      usedBy: [],
    });

    await expect(manager.inspectVolume("ghost")).rejects.toThrow(VolumeNotFoundError);
    await expect(manager.inspectVolume("../escape")).rejects.toThrow(StorageValidationError);
    expect(fake.calls.inspects).toEqual(["pgdata", "scratch"]);

    const gone = fakeDocker({
      volumes: [{ Name: "data" }],
      inspectError: dockerError(404, "no such volume: data"),
    });
    await expect(createVolumeManager(gone.docker).inspectVolume("data")).rejects.toThrow(
      VolumeNotFoundError,
    );

    const broken = fakeDocker({
      volumes: [{ Name: "data" }],
      inspectError: new Error("daemon gone"),
    });
    await expect(createVolumeManager(broken.docker).inspectVolume("data")).rejects.toThrow(
      /daemon gone/,
    );
  });

  it("removes unused volumes without force and protects in-use/missing ones", async () => {
    const fake = fakeDocker({
      volumes: [
        { Name: "unused", Driver: "local" },
        { Name: "in-use", Driver: "local" },
      ],
      containers: [{ Names: ["/app"], Mounts: [{ Type: "volume", Name: "in-use" }] }],
    });
    const manager = createVolumeManager(fake.docker);

    await expect(manager.removeVolume("unused")).resolves.toEqual({
      name: "unused",
      deleted: true,
    });
    expect(fake.calls.removes).toEqual([{ name: "unused", options: { force: false } }]);

    await expect(manager.removeVolume("in-use")).rejects.toThrow(VolumeInUseError);
    await expect(manager.removeVolume("in-use")).rejects.toThrow(/in use by container:app/);
    await expect(manager.removeVolume("ghost")).rejects.toThrow(VolumeNotFoundError);
    await expect(manager.removeVolume("../escape")).rejects.toThrow(StorageValidationError);
    expect(fake.calls.removes).toHaveLength(1);

    // Every removal uses a fresh snapshot; invalid names fail before Docker.
    expect(fake.calls.listVolumes).toBe(4);
  });

  it("maps Docker 404 and 409 errors during removal", async () => {
    const notFound = fakeDocker({
      volumes: [{ Name: "data" }],
      removeError: dockerError(404, "no such volume: data"),
    });
    await expect(createVolumeManager(notFound.docker).removeVolume("data")).rejects.toThrow(
      VolumeNotFoundError,
    );

    const conflict = fakeDocker({
      volumes: [{ Name: "data" }],
      removeError: dockerError(409, "volume is in use - conflict"),
    });
    await expect(createVolumeManager(conflict.docker).removeVolume("data")).rejects.toThrow(
      VolumeInUseError,
    );

    const other = fakeDocker({
      volumes: [{ Name: "data" }],
      removeError: new Error("daemon gone"),
    });
    await expect(createVolumeManager(other.docker).removeVolume("data")).rejects.toThrow(
      /daemon gone/,
    );
  });
});
