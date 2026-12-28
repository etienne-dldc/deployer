import type { PublicSecretsView, PublicServiceSummary } from "@dldc/deployer-api";
import { describe, expect, it } from "vitest";
import {
  backupFileName,
  deployRunKindLabel,
  deployRunStatusLabel,
  describeRedeployResult,
  expectedValueHint,
  filterSecrets,
  filterServices,
  formatBytes,
  formatRunClockTime,
  formatRunDayLabel,
  formatRunDuration,
  formatRunExactTimestamp,
  formatRunRelativeTime,
  formatRunTimestamp,
  matchesQuery,
  runDayKey,
  parseSecretKey,
  pluralize,
  secretStatusLabel,
  secretTypeLabel,
  shortCommit,
  summarizeNextRun,
  summarizeSecrets,
  volumeEntryTypeLabel,
  volumeInspectionLimitNote,
  volumeSafetyNote,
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
  it("formats byte counts with readable binary units", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-10)).toBe("0 B");
    expect(formatBytes(Number.NaN)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1 KiB");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(10 * 1024 * 1024)).toBe("10 MiB");
    expect(formatBytes(1024 ** 3)).toBe("1 GiB");
    expect(formatBytes(1024 ** 4)).toBe("1 TiB");
    expect(formatBytes(1.5 * 1024 ** 4)).toBe("1.5 TiB");
  });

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
    expect(filterSecrets(view, "value visible").groups.map((group) => group.name)).toEqual([
      "caddy",
      "app",
    ]);
    expect(filterSecrets(view, "secret hidden").groups.map((group) => group.name)).toEqual([
      "caddy",
      "app",
    ]);
  });

  it("combines status filters with search queries", () => {
    const defaults = filterSecrets(view, "", "defaults");
    expect(defaults.groups.map((group) => group.name)).toEqual(["caddy"]);
    expect(defaults.groups[0]?.variables.map((variable) => variable.name)).toEqual(["DOMAIN"]);

    const missing = filterSecrets(view, "", "missing");
    expect(missing.groups.map((group) => group.name)).toEqual(["caddy"]);
    expect(missing.groups[0]?.variables.map((variable) => variable.name)).toEqual(["API_KEY"]);

    expect(filterSecrets(view, "caddy", "missing").groups[0]?.variables).toHaveLength(1);
    expect(filterSecrets(view, "caddy", "defaults").groups[0]?.variables).toHaveLength(1);
    expect(filterSecrets(view, "app", "defaults").groups).toEqual([]);

    const allWithQuery = filterSecrets(view, "generated", "all");
    expect(allWithQuery.groups[0]?.variables.map((variable) => variable.name)).toEqual([
      "GENERATED",
    ]);

    expect(filterSecrets(view, "legacy", "defaults").undeclared).toEqual(["old/LEGACY"]);
    expect(filterSecrets(view, "", "all").undeclared).toEqual(["old/LEGACY", "app/EXTRA"]);
  });

  it("parses undeclared stored value keys into group and variable names", () => {
    expect(parseSecretKey("old/LEGACY")).toEqual({ group: "old", name: "LEGACY" });
    expect(parseSecretKey("app/NESTED_NAME")).toEqual({ group: "app", name: "NESTED_NAME" });
    expect(parseSecretKey("missing-slash")).toBeNull();
    expect(parseSecretKey("/NAME")).toBeNull();
    expect(parseSecretKey("group/")).toBeNull();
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

  it("summarizes a declared next run", () => {
    expect(summarizeNextRun({ at: "2026-03-01T00:00:00.000Z" })).toBe("");
    expect(
      summarizeNextRun({
        at: "2026-03-01T00:00:00.000Z",
        reason: "nightly",
        declaredByRunId: "550e8400-e29b-41d4-a716-446655440000",
        declaredAt: "2026-02-01T00:00:00.000Z",
      }),
    ).toContain("nightly · declared by run 550e8400 · declared ");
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

  it("labels volume entry types and explains volume safety", () => {
    expect(volumeEntryTypeLabel("file")).toBe("File");
    expect(volumeEntryTypeLabel("directory")).toBe("Dir");
    expect(volumeEntryTypeLabel("symlink")).toBe("Symlink");
    expect(volumeEntryTypeLabel("other")).toBe("Other");
    expect(volumeSafetyNote({ inUse: false, usedBy: [] })).toMatch(/unused/i);
    expect(volumeSafetyNote({ inUse: false, usedBy: [] })).toMatch(/permanently erases/i);
    expect(volumeSafetyNote({ inUse: true, usedBy: ["container:db", "service:db"] })).toContain(
      "container:db, service:db",
    );
    expect(volumeSafetyNote({ inUse: true, usedBy: [] })).toMatch(/Delete is disabled/);
    expect(volumeInspectionLimitNote()).toMatch(/100 top-level entries/);
    expect(volumeInspectionLimitNote()).toMatch(/32 levels/);
  });

  it("formats deploy run metadata, statuses and timestamps", () => {
    expect(shortCommit(null)).toBe("—");
    expect(shortCommit("abcdef1234567890")).toBe("abcdef1");
    expect(deployRunKindLabel("apply")).toBe("Apply");
    expect(deployRunKindLabel("redeploy")).toBe("Redeploy");
    expect(deployRunStatusLabel("running")).toBe("Running");
    expect(deployRunStatusLabel("success")).toBe("Success");
    expect(deployRunStatusLabel("failed")).toBe("Failed");
    expect(formatRunTimestamp(null)).toBe("—");
    expect(formatRunTimestamp("not-a-date")).toBe("not-a-date");
    const formatted = formatRunTimestamp("2026-01-02T03:04:05.000Z");
    expect(formatted).not.toBe("—");
    expect(formatted).not.toMatch(/Invalid/);
    expect(formatted).toContain("2026");
  });

  it("formats compact run times, local day groups and durations", () => {
    expect(formatRunClockTime(null)).toBe("—");
    expect(formatRunClockTime("not-a-date")).toBe("not-a-date");
    expect(formatRunClockTime("2026-01-02T03:04:05.000Z")).not.toMatch(/Invalid/);

    const now = new Date(2026, 2, 10, 15, 30);
    const today = new Date(2026, 2, 10, 9, 0).toISOString();
    const yesterday = new Date(2026, 2, 9, 23, 45).toISOString();
    const earlier = new Date(2026, 1, 1, 12, 0).toISOString();
    expect(runDayKey(today)).toBe("2026-03-10");
    expect(runDayKey(yesterday)).toBe("2026-03-09");
    expect(runDayKey("not-a-date")).toBe("not-a-date");
    expect(formatRunDayLabel(today, now)).toBe("Today");
    expect(formatRunDayLabel(yesterday, now)).toBe("Yesterday");
    expect(formatRunDayLabel(earlier, now)).not.toBe("Today");
    expect(formatRunDayLabel(earlier, now)).not.toBe("Yesterday");
    expect(formatRunDayLabel(earlier, now)).toContain("2026");
    expect(formatRunDayLabel("not-a-date", now)).toBe("not-a-date");

    expect(formatRunDuration(today, null)).toBeNull();
    expect(formatRunDuration(today, new Date(2026, 2, 10, 9, 0, 0, 450).toISOString())).toBe(
      "450ms",
    );
    expect(formatRunDuration(today, new Date(2026, 2, 10, 9, 0, 1, 500).toISOString())).toBe(
      "1.5s",
    );
    expect(formatRunDuration(today, new Date(2026, 2, 10, 9, 0, 2).toISOString())).toBe("2s");
    expect(formatRunDuration(today, new Date(2026, 2, 10, 9, 1, 5).toISOString())).toBe("1m 5s");
    expect(formatRunDuration(today, new Date(2026, 2, 10, 10, 0, 0).toISOString())).toBe("1h");
    expect(formatRunDuration(today, new Date(2026, 2, 10, 10, 1, 0).toISOString())).toBe("1h 1m");
    expect(formatRunDuration(today, new Date(2026, 2, 9, 12, 0).toISOString())).toBeNull();
    expect(formatRunDuration(today, "not-a-date")).toBeNull();
  });

  it("formats relative run times and exact timestamps with a time zone", () => {
    const now = new Date("2026-03-10T15:30:00.000Z");
    const at = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();

    expect(formatRunRelativeTime(null, now)).toBe("—");
    expect(formatRunRelativeTime("not-a-date", now)).toBe("not-a-date");
    expect(formatRunRelativeTime(at(-30_000), now)).toBe("just now");
    expect(formatRunRelativeTime(at(-60_000), now)).toBe("1 minute ago");
    expect(formatRunRelativeTime(at(-5 * 60_000), now)).toBe("5 minutes ago");
    expect(formatRunRelativeTime(at(-2 * 3_600_000), now)).toBe("2 hours ago");
    expect(formatRunRelativeTime(at(-3 * 86_400_000), now)).toBe("3 days ago");
    expect(formatRunRelativeTime(at(-45 * 86_400_000), now)).toBe("1 month ago");
    expect(formatRunRelativeTime(at(-400 * 86_400_000), now)).toBe("1 year ago");
    expect(formatRunRelativeTime(at(10_000), now)).toBe("in less than a minute");
    expect(formatRunRelativeTime(at(5 * 60_000), now)).toBe("in 5 minutes");
    expect(formatRunRelativeTime(at(2 * 3_600_000), now)).toBe("in 2 hours");

    const value = "2026-01-02T03:04:05.000Z";
    const exact = formatRunExactTimestamp(value);
    expect(exact).toBe(
      new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "long",
      }).format(new Date(value)),
    );
    expect(exact).toContain("2026");
    expect(exact).not.toMatch(/Invalid/);
    expect(formatRunExactTimestamp(null)).toBe("—");
    expect(formatRunExactTimestamp("not-a-date")).toBe("not-a-date");
  });
});
