import { readFile } from "node:fs/promises";
import { extractApi, parse } from "@dldc/ts-api/server";
import { describe, expect, it } from "vitest";
import type { Graph, StorageUsage } from "./graph.ts";

// Moved with graph.ts from packages/sdk: keeps the internal schema contract
// covered alongside the public schema test.

describe("Graph", () => {
  it("is a valid ts-api schema", async () => {
    const source = await readFile(new URL("./graph.ts", import.meta.url), "utf8");
    const graph = parse<{ Graph: Graph }>(source);

    expect(graph.Graph.meta.version).toBeDefined();
    expect(graph.Graph.meta.run).toBeDefined();
    expect(graph.Graph.meta.log).toBeDefined();
    expect(graph.Graph.service.inspect).toBeDefined();
    expect(graph.Graph.service.list).toBeDefined();
    expect(graph.Graph.service.create).toBeDefined();
    expect(graph.Graph.service.update).toBeDefined();
    expect(graph.Graph.service.setObsolete).toBeDefined();
    expect(graph.Graph.wait.serviceConverged).toBeDefined();
    expect(graph.Graph.network.ensure).toBeDefined();
    expect(graph.Graph.secrets.ensure).toBeDefined();
    expect(graph.Graph.image.resolve).toBeDefined();
    expect(graph.Graph.registry.login).toBeDefined();
    expect(graph.Graph.backup.list).toBeDefined();
    expect(graph.Graph.backup.get).toBeDefined();
    expect(graph.Graph.backup.recordBackup).toBeDefined();
    expect(graph.Graph.backup.recordRestore).toBeDefined();
    expect(graph.Graph.schedule.current).toBeDefined();
    expect(graph.Graph.schedule.setNextRun).toBeDefined();
    expect(graph.Graph.schedule.clearNextRun).toBeDefined();
    expect(graph.Graph.state.get).toBeDefined();
    expect(graph.Graph.state.list).toBeDefined();
    expect(graph.Graph.state.set).toBeDefined();
    expect(graph.Graph.state.delete).toBeDefined();
    expect(graph.Graph.storage.usage).toBeDefined();
    expect(graph.Graph.storage.prunePaths).toBeDefined();
    expect(graph.Graph.storage.inspectVolume).toBeDefined();

    const api = extractApi(graph, ["Graph"]);
    const service = api.entries[0]?.children.find((child) => child.name === "service");
    expect(service?.kind).toBe("namespace");
    if (service?.kind === "namespace") {
      expect(service.children.map((child) => child.name)).toContain("setObsolete");
      expect(service.children.map((child) => child.name)).not.toContain("remove");
    }
    const registry = api.entries[0]?.children.find((child) => child.name === "registry");
    expect(registry?.kind).toBe("namespace");
    if (registry?.kind === "namespace") {
      expect(registry.children.map((child) => child.name)).toEqual(["login"]);
    }
    const state = api.entries[0]?.children.find((child) => child.name === "state");
    expect(state?.kind).toBe("namespace");
    if (state?.kind === "namespace") {
      expect(state.children.map((child) => child.name)).toEqual(["get", "list", "set", "delete"]);
    }
    expect(api.types.map((type) => type.name)).toContain("RegistryCredentials");
    expect(api.types.map((type) => type.name)).toContain("ServiceBackupState");
    expect(api.types.map((type) => type.name)).toContain("ScheduledRun");
    const storage = api.entries[0]?.children.find((child) => child.name === "storage");
    expect(storage?.kind).toBe("namespace");
    if (storage?.kind === "namespace") {
      expect(storage.children.map((child) => child.name)).toEqual([
        "usage",
        "prunePaths",
        "inspectVolume",
      ]);
    }
    expect(api.types.map((type) => type.name)).toContain("StateEntryWire");
    expect(api.types.map((type) => type.name)).toContain("StorageUsage");
    expect(api.types.map((type) => type.name)).toContain("StoragePruneResult");
    expect(api.types.map((type) => type.name)).toContain("StorageVolumeInspection");
  });

  it("types controllerDataBytes on StorageUsage", () => {
    const usage: StorageUsage = {
      disk: { totalBytes: 100, usedBytes: 40, freeBytes: 60 },
      controllerDataBytes: 123,
      paths: [],
      volumes: [],
    };

    expect(usage.controllerDataBytes).toBe(123);
  });
});
