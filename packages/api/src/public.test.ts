import { readFile } from "node:fs/promises";
import {
  createBuiltins,
  extractApi,
  getEndpointResponseStructure,
  parse,
} from "@dldc/ts-api/server";
import { webBuiltins } from "@dldc/ts-api/transports/web/builtins";
import { webKindFromStructure } from "@dldc/ts-api/transports/web/types";
import { describe, expect, it } from "vitest";
import type { PublicGraph } from "./public.ts";

describe("PublicGraph", () => {
  it("is a valid ts-api schema with web transport markers", async () => {
    const source = await readFile(new URL("./public.ts", import.meta.url), "utf8");
    const graph = parse<{ PublicGraph: PublicGraph }>(source, {
      builtins: createBuiltins({ ...webBuiltins }),
    });

    expect(graph.PublicGraph.services.list).toBeDefined();
    expect(graph.PublicGraph.services.remove).toBeDefined();
    expect(graph.PublicGraph.deploys.list).toBeDefined();
    expect(graph.PublicGraph.deploys.get).toBeDefined();
    expect(graph.PublicGraph.redeploy.last).toBeDefined();
    expect(graph.PublicGraph.redeploy.start).toBeDefined();
    expect(graph.PublicGraph.secrets.view).toBeDefined();
    expect(graph.PublicGraph.secrets.setValue).toBeDefined();
    expect(graph.PublicGraph.secrets.deleteValue).toBeDefined();
    expect(graph.PublicGraph.secrets.deleteUndeclaredValue).toBeDefined();
    expect(graph.PublicGraph.secrets.generateValue).toBeDefined();
    expect(graph.PublicGraph.secrets.setGroup).toBeDefined();
    expect(graph.PublicGraph.secrets.backup).toBeDefined();
    expect(graph.PublicGraph.secrets.restore).toBeDefined();
    expect(graph.PublicGraph.backups.list).toBeDefined();
    expect(graph.PublicGraph.backups.get).toBeDefined();
    expect(graph.PublicGraph.backups.recordBackup).toBeDefined();
    expect(graph.PublicGraph.backups.recordRestore).toBeDefined();
    expect(graph.PublicGraph.schedule.get).toBeDefined();
    expect(graph.PublicGraph.schedule.clear).toBeDefined();
    expect(graph.PublicGraph.updates.status).toBeDefined();
    expect(graph.PublicGraph.updates.start).toBeDefined();
    expect(graph.PublicGraph.environment.get).toBeDefined();
    expect(graph.PublicGraph.storage.status).toBeDefined();
    expect(graph.PublicGraph.volumes.list).toBeDefined();
    expect(graph.PublicGraph.volumes.inspect).toBeDefined();
    expect(graph.PublicGraph.volumes.remove).toBeDefined();

    const kindOf = (path: string[]) =>
      webKindFromStructure(getEndpointResponseStructure(graph, ["PublicGraph", ...path]));
    expect(kindOf(["services", "list"])).toBe("query");
    expect(kindOf(["services", "remove"])).toBe("mutation");
    expect(kindOf(["deploys", "list"])).toBe("query");
    expect(kindOf(["deploys", "get"])).toBe("query");
    expect(kindOf(["redeploy", "last"])).toBe("mutation");
    expect(kindOf(["redeploy", "start"])).toBe("mutation");
    expect(kindOf(["secrets", "view"])).toBe("query");
    expect(kindOf(["secrets", "setValue"])).toBe("mutation");
    expect(kindOf(["secrets", "deleteValue"])).toBe("mutation");
    expect(kindOf(["secrets", "deleteUndeclaredValue"])).toBe("mutation");
    expect(kindOf(["secrets", "generateValue"])).toBe("mutation");
    expect(kindOf(["secrets", "setGroup"])).toBe("mutation");
    expect(kindOf(["secrets", "backup"])).toBe("query");
    expect(kindOf(["secrets", "restore"])).toBe("mutation");
    expect(kindOf(["backups", "list"])).toBe("query");
    expect(kindOf(["backups", "get"])).toBe("query");
    expect(kindOf(["backups", "recordBackup"])).toBe("mutation");
    expect(kindOf(["backups", "recordRestore"])).toBe("mutation");
    expect(kindOf(["schedule", "get"])).toBe("query");
    expect(kindOf(["schedule", "clear"])).toBe("mutation");
    expect(kindOf(["updates", "status"])).toBe("query");
    expect(kindOf(["updates", "start"])).toBe("mutation");
    expect(kindOf(["environment", "get"])).toBe("query");
    expect(kindOf(["storage", "status"])).toBe("query");
    expect(kindOf(["volumes", "list"])).toBe("query");
    expect(kindOf(["volumes", "inspect"])).toBe("query");
    expect(kindOf(["volumes", "remove"])).toBe("mutation");

    const api = extractApi(graph, ["PublicGraph"]);
    expect(api.entries.map((entry) => entry.name)).toEqual(["PublicGraph"]);
    const services = api.entries[0]?.children.find((child) => child.name === "services");
    expect(services?.kind).toBe("namespace");
    if (services?.kind === "namespace") {
      expect(services.children.map((child) => child.name)).toEqual(["list", "remove"]);
    }
    const deploys = api.entries[0]?.children.find((child) => child.name === "deploys");
    expect(deploys?.kind).toBe("namespace");
    if (deploys?.kind === "namespace") {
      expect(deploys.children.map((child) => child.name)).toEqual(["list", "get"]);
    }
    const redeploy = api.entries[0]?.children.find((child) => child.name === "redeploy");
    expect(redeploy?.kind).toBe("namespace");
    if (redeploy?.kind === "namespace") {
      expect(redeploy.children.map((child) => child.name)).toEqual(["last", "start"]);
    }
    const secrets = api.entries[0]?.children.find((child) => child.name === "secrets");
    expect(secrets?.kind).toBe("namespace");
    if (secrets?.kind === "namespace") {
      expect(secrets.children.map((child) => child.name)).toEqual([
        "view",
        "setValue",
        "deleteValue",
        "deleteUndeclaredValue",
        "generateValue",
        "setGroup",
        "backup",
        "restore",
      ]);
    }
    const backups = api.entries[0]?.children.find((child) => child.name === "backups");
    expect(backups?.kind).toBe("namespace");
    if (backups?.kind === "namespace") {
      expect(backups.children.map((child) => child.name)).toEqual([
        "list",
        "get",
        "recordBackup",
        "recordRestore",
      ]);
    }
    const schedule = api.entries[0]?.children.find((child) => child.name === "schedule");
    expect(schedule?.kind).toBe("namespace");
    if (schedule?.kind === "namespace") {
      expect(schedule.children.map((child) => child.name)).toEqual(["get", "clear"]);
    }
    const updates = api.entries[0]?.children.find((child) => child.name === "updates");
    expect(updates?.kind).toBe("namespace");
    if (updates?.kind === "namespace") {
      expect(updates.children.map((child) => child.name)).toEqual(["status", "start"]);
    }
    const environment = api.entries[0]?.children.find((child) => child.name === "environment");
    expect(environment?.kind).toBe("namespace");
    if (environment?.kind === "namespace") {
      expect(environment.children.map((child) => child.name)).toEqual(["get"]);
    }
    const storage = api.entries[0]?.children.find((child) => child.name === "storage");
    expect(storage?.kind).toBe("namespace");
    if (storage?.kind === "namespace") {
      expect(storage.children.map((child) => child.name)).toEqual(["status"]);
    }
    const volumes = api.entries[0]?.children.find((child) => child.name === "volumes");
    expect(volumes?.kind).toBe("namespace");
    if (volumes?.kind === "namespace") {
      expect(volumes.children.map((child) => child.name)).toEqual(["list", "inspect", "remove"]);
    }
    expect(api.types.map((type) => type.name)).toContain("PublicEnvironment");
    expect(api.types.map((type) => type.name)).toContain("PublicStorageStatus");
    expect(api.types.map((type) => type.name)).toContain("PublicVolume");
    expect(api.types.map((type) => type.name)).toContain("PublicVolumeInspection");
  });
});
