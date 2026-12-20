import type { PublicSecretsView, PublicServiceSummary } from "@dldc/deployer-api";
import { describe, expect, it } from "vitest";
import {
  backupFileName,
  describeRedeployResult,
  expectedValueHint,
  filterSecrets,
  filterServices,
  matchesQuery,
  pluralize,
  secretStatusLabel,
  secretTypeLabel,
  summarizeSecrets,
} from "./format.ts";

const services: PublicServiceSummary[] = [
  { name: "caddy", image: "caddy", replicas: 1, toDelete: false },
  { name: "old-site", image: "old-image", replicas: 2, toDelete: true },
];

const view: PublicSecretsView = {
  groups: [
    {
      name: "caddy",
      variables: [
        {
          name: "API_KEY",
          description: "OVH application key",
          type: "string",
          secret: true,
          required: true,
          generate: false,
          status: "missing",
        },
        {
          name: "DOMAIN",
          type: "string",
          secret: false,
          required: false,
          generate: false,
          status: "default",
          value: "example.test",
        },
      ],
    },
    {
      name: "app",
      variables: [
        {
          name: "NUMBER",
          type: "number",
          secret: false,
          required: false,
          generate: false,
          status: "set",
          value: "42",
        },
        {
          name: "GENERATED",
          type: "string",
          secret: true,
          required: false,
          generate: true,
          length: 24,
          status: "set",
        },
      ],
    },
  ],
  missing: ["caddy/API_KEY"],
  undeclared: ["old/LEGACY", "app/EXTRA"],
};

describe("format helpers", () => {
  it("matches queries case-insensitively across fields", () => {
    expect(matchesQuery("  ", "anything")).toBe(true);
    expect(matchesQuery("CADDY", "x", "Caddy")).toBe(true);
    expect(matchesQuery("missing", "caddy")).toBe(false);
  });

  it("filters services by name, image, replicas and status", () => {
    expect(filterServices(services, "").map((service) => service.name)).toEqual([
      "caddy",
      "old-site",
    ]);
    expect(filterServices(services, "old-image").map((service) => service.name)).toEqual([
      "old-site",
    ]);
    expect(filterServices(services, "2").map((service) => service.name)).toEqual(["old-site"]);
    expect(filterServices(services, "marked").map((service) => service.name)).toEqual(["old-site"]);
    expect(filterServices(services, "nomatch")).toEqual([]);
  });

  it("filters secret groups by group name or variable metadata", () => {
    const byGroup = filterSecrets(view, "caddy");
    expect(byGroup.groups.map((group) => group.name)).toEqual(["caddy"]);
    expect(byGroup.groups[0]?.variables).toHaveLength(2);
    expect(byGroup.undeclared).toEqual([]);

    const byVariable = filterSecrets(view, "generated");
    expect(byVariable.groups.map((group) => group.name)).toEqual(["app"]);
    expect(byVariable.groups[0]?.variables.map((variable) => variable.name)).toEqual(["GENERATED"]);

    const byStatus = filterSecrets(view, "missing");
    expect(byStatus.groups.map((group) => group.name)).toEqual(["caddy"]);
    expect(byStatus.groups[0]?.variables.map((variable) => variable.name)).toEqual(["API_KEY"]);

    expect(filterSecrets(view, "legacy").undeclared).toEqual(["old/LEGACY"]);
    expect(filterSecrets(view, "legacy").groups).toEqual([]);
  });

  it("summarizes and labels secret views", () => {
    expect(summarizeSecrets(view)).toEqual({
      groups: 2,
      variables: 4,
      set: 2,
      default: 1,
      missing: 1,
      requiredMissing: 1,
      undeclared: 2,
    });
    expect(pluralize(1, "service")).toBe("1 service");
    expect(pluralize(2, "service")).toBe("2 services");
    expect(secretStatusLabel("set")).toBe("Set");
    expect(secretStatusLabel("default")).toBe("Default");
    expect(secretStatusLabel("missing")).toBe("Missing");
    expect(secretTypeLabel("json")).toBe("JSON");
    expect(expectedValueHint(view.groups[0]!.variables[0]!)).toMatch(/never be displayed/);
    expect(expectedValueHint(view.groups[0]!.variables[1]!)).toBe("Enter a string value.");
    expect(backupFileName()).toBe("deployer-secrets-backup.json");
  });

  it("describes redeploy results including failed runs and missing commits", () => {
    expect(
      describeRedeployResult({
        runId: "run-1",
        commit: "abcdef123456",
        status: "success",
        logs: "",
      }),
    ).toBe("Redeploy succeeded — commit abcdef1 (run run-1).");
    expect(
      describeRedeployResult({
        runId: "run-2",
        commit: null,
        status: "failed",
        logs: "boom\n",
      }),
    ).toBe("Redeploy failed — no commit (run run-2).");
  });
});
