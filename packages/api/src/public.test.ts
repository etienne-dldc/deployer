import { readFile } from "node:fs/promises";
import { extractApi, parse } from "@dldc/ts-api/server";
import { describe, expect, it } from "vitest";
import type { PublicGraph } from "./public.ts";

describe("PublicGraph", () => {
  it("is a valid ts-api schema", async () => {
    const source = await readFile(new URL("./public.ts", import.meta.url), "utf8");
    const graph = parse<{ PublicGraph: PublicGraph }>(source);

    expect(graph.PublicGraph.services.list).toBeDefined();
    expect(graph.PublicGraph.services.remove).toBeDefined();
    expect(graph.PublicGraph.deploys.list).toBeDefined();
    expect(graph.PublicGraph.deploys.get).toBeDefined();
    expect(graph.PublicGraph.redeploy.last).toBeDefined();
    expect(graph.PublicGraph.secrets.view).toBeDefined();
    expect(graph.PublicGraph.secrets.setValue).toBeDefined();
    expect(graph.PublicGraph.secrets.deleteValue).toBeDefined();
    expect(graph.PublicGraph.secrets.generateValue).toBeDefined();
    expect(graph.PublicGraph.secrets.setGroup).toBeDefined();
    expect(graph.PublicGraph.secrets.backup).toBeDefined();
    expect(graph.PublicGraph.secrets.restore).toBeDefined();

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
      expect(redeploy.children.map((child) => child.name)).toEqual(["last"]);
    }
    const secrets = api.entries[0]?.children.find((child) => child.name === "secrets");
    expect(secrets?.kind).toBe("namespace");
    if (secrets?.kind === "namespace") {
      expect(secrets.children.map((child) => child.name)).toEqual([
        "view",
        "setValue",
        "deleteValue",
        "generateValue",
        "setGroup",
        "backup",
        "restore",
      ]);
    }
  });
});
