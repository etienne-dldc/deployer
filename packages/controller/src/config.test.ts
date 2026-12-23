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
});
