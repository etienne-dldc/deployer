import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";
import { currentControllerVersion } from "./version.ts";

describe("loadConfig", () => {
  it("refuses to start without a public token", () => {
    expect(() => loadConfig({})).toThrow("DEPLOYER_TOKEN");
  });

  it("parses the port and defaults the host, root and sockets", () => {
    expect(loadConfig({ DEPLOYER_TOKEN: "secret", PORT: "9000" })).toEqual({
      publicToken: "secret",
      port: 9000,
      host: "0.0.0.0",
      rootDir: resolve(".deployer"),
      socketPath: resolve(".deployer/run/deployer.sock"),
      dockerSocket: "/var/run/docker.sock",
      dockerConfigPath: "/root/.docker/config.json",
      runnerImage: "deployer-runner-base:dev",
      runTimeoutMs: 600_000,
      schedulePollIntervalMs: 30_000,
      jobTimeoutMs: 600_000,
      controllerVersion: currentControllerVersion(),
      controllerContainer: "deployer-controller",
      updateDisabled: false,
      updateCheckIntervalMs: 300_000,
      updateHealthTimeoutMs: 120_000,
      logMaxSizeBytes: 10 * 1024 * 1024,
      logMaxFiles: 3,
      runRetentionCount: 100,
      runRetentionDays: 30,
      repoHistoryCount: 100,
      imagePruneAgeDays: 7,
      maintenanceIntervalMs: 21_600_000,
      storageRoots: ["/src/data"],
      environment: {
        configured: false,
        name: "Deployer",
        kind: "custom",
        color: "gray",
      },
    });
  });

  it("derives the socket from the data directory", () => {
    const config = loadConfig({
      DEPLOYER_TOKEN: "secret",
      DEPLOYER_DATA_DIR: "/root/deployer-data",
      DOCKER_SOCKET: "/run/docker.sock",
    });

    expect(config.rootDir).toBe("/root/deployer-data");
    expect(config.socketPath).toBe("/root/deployer-data/run/deployer.sock");
    expect(config.dockerSocket).toBe("/run/docker.sock");
  });

  it("honours an explicit socket path", () => {
    const config = loadConfig({
      DEPLOYER_TOKEN: "secret",
      DEPLOYER_DATA_DIR: "/data",
      DEPLOYER_SOCKET_PATH: "/run/deployer/deployer.sock",
    });

    expect(config.rootDir).toBe("/data");
    expect(config.socketPath).toBe("/run/deployer/deployer.sock");
  });

  it("rejects an invalid port", () => {
    expect(() => loadConfig({ DEPLOYER_TOKEN: "secret", PORT: "nope" })).toThrow("Invalid PORT");
  });

  it("honours an explicit Docker config path", () => {
    expect(
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_DOCKER_CONFIG: "/run/docker-config.json" })
        .dockerConfigPath,
    ).toBe("/run/docker-config.json");
  });

  it("reads the run timeout", () => {
    expect(
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_RUN_TIMEOUT_MS: "5000" }).runTimeoutMs,
    ).toBe(5000);
    expect(() => loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_RUN_TIMEOUT_MS: "0" })).toThrow(
      "Invalid DEPLOYER_RUN_TIMEOUT_MS",
    );
  });

  it("reads the job timeout cap", () => {
    expect(
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_JOB_TIMEOUT_MS: "9000" }).jobTimeoutMs,
    ).toBe(9000);
    expect(() => loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_JOB_TIMEOUT_MS: "nope" })).toThrow(
      "Invalid DEPLOYER_JOB_TIMEOUT_MS",
    );
  });

  it("reads the schedule poll interval", () => {
    expect(
      loadConfig({
        DEPLOYER_TOKEN: "secret",
        DEPLOYER_SCHEDULE_POLL_INTERVAL_MS: "1500",
      }).schedulePollIntervalMs,
    ).toBe(1500);
    expect(() =>
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_SCHEDULE_POLL_INTERVAL_MS: "nope" }),
    ).toThrow("Invalid DEPLOYER_SCHEDULE_POLL_INTERVAL_MS");
  });

  it("reads controller self-update settings and defaults", () => {
    const defaults = loadConfig({ DEPLOYER_TOKEN: "secret" });
    expect(defaults.controllerContainer).toBe("deployer-controller");
    expect(defaults.updateDisabled).toBe(false);
    expect(defaults.updateCheckIntervalMs).toBe(300_000);
    expect(defaults.updateHealthTimeoutMs).toBe(120_000);

    const configured = loadConfig({
      DEPLOYER_TOKEN: "secret",
      DEPLOYER_CONTROLLER_CONTAINER: "custom-controller",
      DEPLOYER_UPDATE_DISABLED: "1",
      DEPLOYER_UPDATE_CHECK_INTERVAL_MS: "1000",
      DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS: "5000",
    });
    expect(configured.controllerContainer).toBe("custom-controller");
    expect(configured.updateDisabled).toBe(true);
    expect(configured.updateCheckIntervalMs).toBe(1000);
    expect(configured.updateHealthTimeoutMs).toBe(5000);

    expect(() =>
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_UPDATE_DISABLED: "maybe" }),
    ).toThrow("Invalid DEPLOYER_UPDATE_DISABLED");
    expect(() =>
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_UPDATE_CHECK_INTERVAL_MS: "0" }),
    ).toThrow("Invalid DEPLOYER_UPDATE_CHECK_INTERVAL_MS");
  });

  it("parses log rotation sizes and limits", () => {
    const defaults = loadConfig({ DEPLOYER_TOKEN: "secret" });
    expect(defaults.logMaxSizeBytes).toBe(10 * 1024 * 1024);
    expect(defaults.logMaxFiles).toBe(3);

    expect(
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_LOG_MAX_SIZE: "2k" }).logMaxSizeBytes,
    ).toBe(2048);
    expect(
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_LOG_MAX_SIZE: "1.5M" }).logMaxSizeBytes,
    ).toBe(1.5 * 1024 * 1024);
    expect(
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_LOG_MAX_SIZE: "512" }).logMaxSizeBytes,
    ).toBe(512);
    expect(
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_LOG_MAX_SIZE: "1G" }).logMaxSizeBytes,
    ).toBe(1024 * 1024 * 1024);
    expect(
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_LOG_MAX_SIZE: "10b" }).logMaxSizeBytes,
    ).toBe(10);
    expect(loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_LOG_MAX_FILES: "5" }).logMaxFiles).toBe(
      5,
    );

    for (const invalid of ["0", "0m", "nope", "-1k", "1.2.3m", "10x"]) {
      expect(() =>
        loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_LOG_MAX_SIZE: invalid }),
      ).toThrow("Invalid DEPLOYER_LOG_MAX_SIZE");
    }
    expect(() => loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_LOG_MAX_FILES: "0" })).toThrow(
      "Invalid DEPLOYER_LOG_MAX_FILES",
    );
  });

  it("parses, normalizes and dedupes storage roots", () => {
    expect(loadConfig({ DEPLOYER_TOKEN: "secret" }).storageRoots).toEqual(["/src/data"]);
    expect(
      loadConfig({
        DEPLOYER_TOKEN: "secret",
        DEPLOYER_STORAGE_ROOTS: " /src/data , /mnt/backups/ , /src/data/, /mnt/backups ",
      }).storageRoots,
    ).toEqual(["/src/data", "/mnt/backups"]);
    expect(
      loadConfig({
        DEPLOYER_TOKEN: "secret",
        DEPLOYER_STORAGE_ROOTS: "/src/data/app/..",
      }).storageRoots,
    ).toEqual(["/src/data"]);

    for (const invalid of ["/src/data,", ",/src/data", "/src/data,,/mnt", "relative/path"]) {
      expect(() =>
        loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_STORAGE_ROOTS: invalid }),
      ).toThrow("DEPLOYER_STORAGE_ROOTS");
    }
    expect(() =>
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_STORAGE_ROOTS: "/src/data\0bad" }),
    ).toThrow("DEPLOYER_STORAGE_ROOTS");
    // Blank env values fall back to the default rather than rejecting.
    expect(
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_STORAGE_ROOTS: "  " }).storageRoots,
    ).toEqual(["/src/data"]);
  });

  it("reads retention, history compaction, image prune and maintenance settings", () => {
    const configured = loadConfig({
      DEPLOYER_TOKEN: "secret",
      DEPLOYER_RUN_RETENTION_COUNT: "50",
      DEPLOYER_RUN_RETENTION_DAYS: "14",
      DEPLOYER_REPO_HISTORY_COUNT: "25",
      DEPLOYER_IMAGE_PRUNE_AGE_DAYS: "9",
      DEPLOYER_MAINTENANCE_INTERVAL_MS: "60000",
    });
    expect(configured.runRetentionCount).toBe(50);
    expect(configured.runRetentionDays).toBe(14);
    expect(configured.repoHistoryCount).toBe(25);
    expect(configured.imagePruneAgeDays).toBe(9);
    expect(configured.maintenanceIntervalMs).toBe(60_000);

    for (const name of [
      "DEPLOYER_RUN_RETENTION_COUNT",
      "DEPLOYER_RUN_RETENTION_DAYS",
      "DEPLOYER_REPO_HISTORY_COUNT",
      "DEPLOYER_IMAGE_PRUNE_AGE_DAYS",
      "DEPLOYER_MAINTENANCE_INTERVAL_MS",
    ]) {
      expect(() => loadConfig({ DEPLOYER_TOKEN: "secret", [name]: "0" })).toThrow(name);
    }
  });

  it("parses environment identity branding and derives sensible defaults", () => {
    expect(loadConfig({ DEPLOYER_TOKEN: "secret" }).environment).toEqual({
      configured: false,
      name: "Deployer",
      kind: "custom",
      color: "gray",
    });

    expect(
      loadConfig({
        DEPLOYER_TOKEN: "secret",
        DEPLOYER_ENV_NAME: "  Prod EU  ",
        DEPLOYER_ENV_KIND: "Production",
        DEPLOYER_ENV_COLOR: "RED",
      }).environment,
    ).toEqual({
      configured: true,
      name: "Prod EU",
      kind: "production",
      color: "red",
    });

    expect(
      loadConfig({
        DEPLOYER_TOKEN: "secret",
        DEPLOYER_ENV_NAME: "Acme",
        DEPLOYER_ENV_KIND: "staging",
        DEPLOYER_ENV_COLOR: "#A1B2C3",
      }).environment,
    ).toEqual({
      configured: true,
      name: "Acme",
      kind: "staging",
      color: "#a1b2c3",
    });

    // Only a kind: derive its display name and default color.
    expect(
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_ENV_KIND: "production" }).environment,
    ).toEqual({
      configured: true,
      name: "Production",
      kind: "production",
      color: "red",
    });

    // Only a name matching a kind: infer kind and color.
    expect(
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_ENV_NAME: "Staging" }).environment,
    ).toEqual({
      configured: true,
      name: "Staging",
      kind: "staging",
      color: "amber",
    });

    expect(
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_ENV_NAME: "My App" }).environment,
    ).toEqual({
      configured: true,
      name: "My App",
      kind: "custom",
      color: "gray",
    });

    expect(
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_ENV_COLOR: "blue" }).environment,
    ).toEqual({
      configured: true,
      name: "Deployer",
      kind: "custom",
      color: "blue",
    });

    expect(
      loadConfig({
        DEPLOYER_TOKEN: "secret",
        DEPLOYER_ENV_NAME: "   ",
        DEPLOYER_ENV_KIND: "",
        DEPLOYER_ENV_COLOR: " ",
      }).environment.configured,
    ).toBe(false);
  });

  it("rejects invalid environment identity values", () => {
    expect(() =>
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_ENV_NAME: "line\nbreak" }),
    ).toThrow("Invalid DEPLOYER_ENV_NAME");
    expect(() =>
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_ENV_NAME: "x".repeat(33) }),
    ).toThrow("Invalid DEPLOYER_ENV_NAME");
    expect(() =>
      loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_ENV_NAME: "bad\u0007name" }),
    ).toThrow("Invalid DEPLOYER_ENV_NAME");

    expect(() => loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_ENV_KIND: "qa" })).toThrow(
      "Invalid DEPLOYER_ENV_KIND",
    );

    for (const color of ["pink", "#abc", "#12345g", "rgb(0,0,0)", "red; bad"]) {
      expect(() => loadConfig({ DEPLOYER_TOKEN: "secret", DEPLOYER_ENV_COLOR: color })).toThrow(
        "Invalid DEPLOYER_ENV_COLOR",
      );
    }
  });
});
