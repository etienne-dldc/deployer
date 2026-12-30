import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Docker from "dockerode";
import { afterEach, describe, expect, it } from "vitest";
import type { ServiceConfig } from "@dldc/deployer-sdk";
import { equal } from "../internal/equal.ts";
import { ServiceFileStore, serviceFileHostName } from "./files.ts";
import { fromSwarm, toSwarm } from "./spec.ts";

const config: ServiceConfig = {
  image: "traefik/whoami:v1.10",
  replicas: 2,
  command: ["/bin/sh", "-c", "whoami"],
  env: [
    { name: "EMPTY", value: "" },
    { name: "EQUALS", value: "a=b" },
    { name: "WHOAMI_NAME", value: "hello" },
  ],
  ports: [{ target: 80, published: 8081 }],
  labels: [{ name: "edge.host", value: "hello.example.com" }],
};

const fullConfig: ServiceConfig = {
  ...config,
  networks: [{ name: "apps", aliases: ["hello", "www"] }, { name: "internal" }],
  mounts: [
    { type: "bind", source: "/data/hello", target: "/data" },
    { type: "volume", source: "cache", target: "/cache", readOnly: true },
  ],
  healthcheck: {
    test: ["CMD", "curl", "-f", "http://localhost"],
    intervalMs: 10_000,
    timeoutMs: 2_000,
    retries: 3,
    startPeriodMs: 5_000,
  },
  restart: {
    condition: "on-failure",
    delayMs: 1_500,
    maxAttempts: 5,
    windowMs: 60_000,
  },
  update: {
    parallelism: 2,
    delayMs: 1_000,
    order: "start-first",
    failureAction: "rollback",
    monitorMs: 3_000,
    maxFailureRatio: 0.25,
  },
  rollback: {
    parallelism: 3,
    delayMs: 2_000,
    order: "start-first",
    failureAction: "continue",
    monitorMs: 4_000,
    maxFailureRatio: 0.1,
  },
  stopGracePeriodMs: 30_000,
};

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("toSwarm", () => {
  it("maps the canonical config onto a Swarm spec", () => {
    expect(toSwarm(config)).toEqual({
      TaskTemplate: {
        ContainerSpec: {
          Image: "traefik/whoami:v1.10",
          Args: ["/bin/sh", "-c", "whoami"],
          Env: ["EMPTY=", "EQUALS=a=b", "WHOAMI_NAME=hello"],
        },
        LogDriver: {
          Name: "json-file",
          Options: { "max-size": String(10 * 1024 * 1024), "max-file": "3" },
        },
      },
      Mode: { Replicated: { Replicas: 2 } },
      Labels: { "edge.host": "hello.example.com" },
      EndpointSpec: { Ports: [{ Protocol: "tcp", TargetPort: 80, PublishedPort: 8081 }] },
    });
  });

  it("maps networks, mounts, healthcheck, restart and lifecycle fields", () => {
    expect(toSwarm(fullConfig)).toEqual({
      TaskTemplate: {
        ContainerSpec: {
          Image: "traefik/whoami:v1.10",
          Args: ["/bin/sh", "-c", "whoami"],
          Env: ["EMPTY=", "EQUALS=a=b", "WHOAMI_NAME=hello"],
          Mounts: [
            { Type: "bind", Source: "/data/hello", Target: "/data" },
            {
              Type: "volume",
              Source: "cache",
              Target: "/cache",
              ReadOnly: true,
            },
          ],
          Healthcheck: {
            Test: ["CMD", "curl", "-f", "http://localhost"],
            Interval: 10_000_000_000,
            Timeout: 2_000_000_000,
            Retries: 3,
            StartPeriod: 5_000_000_000,
          },
          StopGracePeriod: 30_000_000_000,
        },
        Networks: [{ Target: "apps", Aliases: ["hello", "www"] }, { Target: "internal" }],
        RestartPolicy: {
          Condition: "on-failure",
          Delay: 1_500_000_000,
          MaxAttempts: 5,
          Window: 60_000_000_000,
        },
        LogDriver: {
          Name: "json-file",
          Options: { "max-size": String(10 * 1024 * 1024), "max-file": "3" },
        },
      },
      Mode: { Replicated: { Replicas: 2 } },
      Labels: { "edge.host": "hello.example.com" },
      EndpointSpec: { Ports: [{ Protocol: "tcp", TargetPort: 80, PublishedPort: 8081 }] },
      UpdateConfig: {
        Parallelism: 2,
        Delay: 1_000_000_000,
        FailureAction: "rollback",
        Monitor: 3_000_000_000,
        MaxFailureRatio: 0.25,
        Order: "start-first",
      },
      RollbackConfig: {
        Parallelism: 3,
        Delay: 2_000_000_000,
        FailureAction: "continue",
        Monitor: 4_000_000_000,
        MaxFailureRatio: 0.1,
        Order: "start-first",
      },
    });
  });

  it("emits Docker's canonical Healthcheck field for healthchecks", () => {
    const spec = toSwarm({
      image: "o11ylite",
      replicas: 1,
      healthcheck: {
        test: ["CMD", "wget", "-qO-", "http://localhost/health"],
        intervalMs: 10_000,
        timeoutMs: 2_000,
        retries: 3,
        startPeriodMs: 5_000,
      },
    });
    const taskSpec = spec.TaskTemplate;
    const containerSpec =
      taskSpec && "ContainerSpec" in taskSpec ? taskSpec.ContainerSpec : undefined;
    expect(containerSpec).toHaveProperty("Healthcheck", {
      Test: ["CMD", "wget", "-qO-", "http://localhost/health"],
      Interval: 10_000_000_000,
      Timeout: 2_000_000_000,
      Retries: 3,
      StartPeriod: 5_000_000_000,
    });
    expect(containerSpec).not.toHaveProperty("HealthCheck");
  });

  it("fills required update defaults when omitted", () => {
    const spec = toSwarm({
      image: "nginx",
      replicas: 1,
      update: { order: "start-first" },
      rollback: { parallelism: 3 },
    });
    expect(spec.UpdateConfig).toEqual({ Parallelism: 1, Order: "start-first" });
    expect(spec.RollbackConfig).toEqual({ Parallelism: 3, Order: "stop-first" });
  });

  it("omits empty optional fields", () => {
    expect(
      toSwarm({
        image: "nginx",
        replicas: 1,
        networks: [{ name: "apps", aliases: [] }],
        mounts: [],
        healthcheck: { test: ["NONE"] },
      }),
    ).toEqual({
      TaskTemplate: {
        ContainerSpec: { Image: "nginx", Healthcheck: { Test: ["NONE"] } },
        Networks: [{ Target: "apps" }],
        LogDriver: {
          Name: "json-file",
          Options: { "max-size": String(10 * 1024 * 1024), "max-file": "3" },
        },
      },
      Mode: { Replicated: { Replicas: 1 } },
    });
  });

  it("omits Docker's default 5s restart delay when mapping to Swarm", () => {
    const onFailure = toSwarm({
      image: "nginx",
      replicas: 1,
      restart: { condition: "on-failure", delayMs: 5_000 },
    });
    expect(onFailure.TaskTemplate).toHaveProperty("RestartPolicy", { Condition: "on-failure" });

    const defaultPolicy = toSwarm({
      image: "nginx",
      replicas: 1,
      restart: { condition: "any", delayMs: 5_000, maxAttempts: 0 },
    });
    expect(defaultPolicy.TaskTemplate).not.toHaveProperty("RestartPolicy");

    const customDelay = toSwarm({
      image: "nginx",
      replicas: 1,
      restart: { condition: "on-failure", delayMs: 6_000 },
    });
    expect(customDelay.TaskTemplate).toHaveProperty("RestartPolicy", {
      Condition: "on-failure",
      Delay: 6_000_000_000,
    });
  });

  it("sorts env and labels so writes are canonical", () => {
    const spec = toSwarm({
      image: "nginx",
      replicas: 1,
      env: [
        { name: "B", value: "2" },
        { name: "A", value: "1" },
      ],
    });

    const taskSpec = spec.TaskTemplate;
    const containerSpec =
      taskSpec && "ContainerSpec" in taskSpec ? taskSpec.ContainerSpec : undefined;
    expect(containerSpec).toMatchObject({ Env: ["A=1", "B=2"] });
  });

  it("derives read-only mounts from stored files and strips them from config mounts", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "deployer-spec-files-"));
    directories.push(rootDir);
    const store = new ServiceFileStore(rootDir);
    const files = [
      { target: "/etc/caddy/Caddyfile", content: 'example.com { respond "ok" }\n' },
      {
        target: "/etc/caddy/other/Caddyfile",
        content: "other\n",
        mode: 0o600,
      },
    ];
    await store.write("caddy", files, ["caddy", "reload"]);
    const desired: ServiceConfig = {
      image: "caddy",
      replicas: 1,
      mounts: [{ type: "bind", source: "/data", target: "/data" }],
      files,
      reload: ["caddy", "reload"],
    };

    const spec = toSwarm(desired, { rootDir, serviceName: "caddy" });
    const taskSpec = spec.TaskTemplate;
    const containerSpec =
      taskSpec && "ContainerSpec" in taskSpec ? taskSpec.ContainerSpec : undefined;
    expect(containerSpec?.Mounts).toEqual([
      { Type: "bind", Source: "/data", Target: "/data" },
      {
        Type: "bind",
        Source: join(
          rootDir,
          "services",
          "caddy",
          "files",
          serviceFileHostName("/etc/caddy/Caddyfile"),
        ),
        Target: "/etc/caddy/Caddyfile",
        ReadOnly: true,
      },
      {
        Type: "bind",
        Source: join(
          rootDir,
          "services",
          "caddy",
          "files",
          serviceFileHostName("/etc/caddy/other/Caddyfile"),
        ),
        Target: "/etc/caddy/other/Caddyfile",
        ReadOnly: true,
      },
    ]);

    const stripped = fromSwarm(spec, { rootDir, serviceName: "caddy" });
    expect(stripped.mounts).toEqual([{ type: "bind", source: "/data", target: "/data" }]);
    // Two targets with the same basename get distinct stable host filenames.
    expect(serviceFileHostName(files[0]!.target)).not.toBe(serviceFileHostName(files[1]!.target));
  });

  it("rejects reserved deployer labels", () => {
    expect(() =>
      toSwarm({
        image: "nginx",
        replicas: 1,
        labels: [{ name: "com.deployer.secret.FOO", value: "1" }],
      }),
    ).toThrow("reserved");
  });

  it("rejects duplicate env names", () => {
    expect(() =>
      toSwarm({
        image: "nginx",
        replicas: 1,
        env: [
          { name: "A", value: "1" },
          { name: "A", value: "2" },
        ],
      }),
    ).toThrow("duplicate env var");
  });

  it("applies the controller default json-file log rotation to every service", () => {
    const spec = toSwarm(config, {
      loggingDefaults: { maxSizeBytes: 20 * 1024 * 1024, maxFiles: 5 },
    });
    expect(spec.TaskTemplate).toHaveProperty("LogDriver", {
      Name: "json-file",
      Options: { "max-size": String(20 * 1024 * 1024), "max-file": "5" },
    });
  });

  it("merges per-service logging overrides with controller defaults", () => {
    const spec = toSwarm(
      { image: "nginx", replicas: 1, logging: { maxFiles: 7 } },
      { loggingDefaults: { maxSizeBytes: 2 * 1024 * 1024, maxFiles: 3 } },
    );
    expect(spec.TaskTemplate).toHaveProperty("LogDriver", {
      Name: "json-file",
      Options: { "max-size": String(2 * 1024 * 1024), "max-file": "7" },
    });

    const custom = toSwarm({
      image: "nginx",
      replicas: 1,
      logging: { maxSizeBytes: 4 * 1024 * 1024, maxFiles: 2 },
    });
    expect(custom.TaskTemplate).toHaveProperty("LogDriver", {
      Name: "json-file",
      Options: { "max-size": String(4 * 1024 * 1024), "max-file": "2" },
    });
  });

  it("rejects invalid logging bounds", () => {
    for (const logging of [
      { maxSizeBytes: 512 },
      { maxSizeBytes: 1024 * 1024 * 1024 + 1 },
      { maxSizeBytes: 1.5 },
      { maxSizeBytes: -1 },
      { maxFiles: 0 },
      { maxFiles: 101 },
      { maxFiles: 1.5 },
    ]) {
      expect(() => toSwarm({ image: "nginx", replicas: 1, logging })).toThrow(/logging/);
    }
    expect(() =>
      toSwarm(
        { image: "nginx", replicas: 1 },
        { loggingDefaults: { maxSizeBytes: 512, maxFiles: 3 } },
      ),
    ).toThrow(/logging/);
  });
});

describe("fromSwarm", () => {
  it("round-trips a canonical config", () => {
    expect(fromSwarm(toSwarm(config))).toEqual(config);
  });

  it("round-trips all API 2 fields", () => {
    expect(fromSwarm(toSwarm(fullConfig))).toEqual(fullConfig);
  });

  it("absorbs Docker defaults and ordering", () => {
    const live = {
      TaskTemplate: {
        ContainerSpec: {
          Image: "nginx",
          // An entrypoint override is outside the managed type: only Args is
          // the `command`.
          Command: ["/custom-entrypoint"],
          Args: ["--port", "80"],
          Env: ["B=2", "A=1"],
          Labels: { "com.docker.stack.image": "nginx" },
        },
      },
      Mode: { Replicated: { Replicas: 1 } },
      Labels: { "com.deployer.internal": "x", zone: "eu" },
      EndpointSpec: {
        Ports: [
          { Protocol: "tcp" as const, TargetPort: 443, PublishedPort: 8443 },
          { Protocol: "tcp" as const, TargetPort: 80, PublishedPort: 8080 },
        ],
      },
    };

    expect(fromSwarm(live)).toEqual({
      image: "nginx",
      replicas: 1,
      command: ["--port", "80"],
      env: [
        { name: "A", value: "1" },
        { name: "B", value: "2" },
      ],
      labels: [{ name: "zone", value: "eu" }],
      ports: [
        { target: 80, published: 8080 },
        { target: 443, published: 8443 },
      ],
    });
  });

  it("reads Docker's canonical Healthcheck field with full and partial fields", () => {
    const withStartPeriod = {
      TaskTemplate: {
        ContainerSpec: {
          Image: "o11ylite",
          Healthcheck: {
            Test: ["CMD", "wget", "-qO-", "http://localhost/health"],
            Interval: 10_000_000_000,
            Timeout: 2_000_000_000,
            Retries: 3,
            StartPeriod: 5_000_000_000,
          },
        },
      },
      Mode: { Replicated: { Replicas: 1 } },
    };
    expect(fromSwarm(withStartPeriod)).toEqual({
      image: "o11ylite",
      replicas: 1,
      healthcheck: {
        test: ["CMD", "wget", "-qO-", "http://localhost/health"],
        intervalMs: 10_000,
        timeoutMs: 2_000,
        retries: 3,
        startPeriodMs: 5_000,
      },
    });

    const withoutStartPeriod = {
      TaskTemplate: {
        ContainerSpec: {
          Image: "dozzle",
          Healthcheck: {
            Test: ["CMD", "/dozzle", "healthcheck"],
            Interval: 30_000_000_000,
            Timeout: 5_000_000_000,
            Retries: 3,
          },
        },
      },
      Mode: { Replicated: { Replicas: 1 } },
    };
    expect(fromSwarm(withoutStartPeriod)).toEqual({
      image: "dozzle",
      replicas: 1,
      healthcheck: {
        test: ["CMD", "/dozzle", "healthcheck"],
        intervalMs: 30_000,
        timeoutMs: 5_000,
        retries: 3,
      },
    });
  });

  it("accepts legacy HealthCheck as a fallback", () => {
    expect(
      fromSwarm({
        TaskTemplate: {
          ContainerSpec: {
            Image: "nginx",
            HealthCheck: { Test: ["CMD", "true"], Interval: 5_000_000_000 },
          },
        },
        Mode: { Replicated: { Replicas: 1 } },
      }),
    ).toEqual({
      image: "nginx",
      replicas: 1,
      healthcheck: { test: ["CMD", "true"], intervalMs: 5_000 },
    });
  });

  it("compares equal when live specs use Docker's Healthcheck field", () => {
    const o11ylite: ServiceConfig = {
      image: "ghcr.io/etienne-dldc/o11ylite:latest",
      replicas: 1,
      healthcheck: {
        test: ["CMD", "wget", "-qO-", "http://localhost/health"],
        intervalMs: 10_000,
        timeoutMs: 2_000,
        retries: 3,
        startPeriodMs: 5_000,
      },
    };
    const o11yliteLive = {
      TaskTemplate: {
        ContainerSpec: {
          Image: "ghcr.io/etienne-dldc/o11ylite:latest",
          Healthcheck: {
            Test: ["CMD", "wget", "-qO-", "http://localhost/health"],
            Interval: 10_000_000_000,
            Timeout: 2_000_000_000,
            Retries: 3,
            StartPeriod: 5_000_000_000,
          },
        },
      },
      Mode: { Replicated: { Replicas: 1 } },
    };
    expect(equal(o11ylite, fromSwarm(o11yliteLive))).toBe(true);

    const dozzle: ServiceConfig = {
      image: "amir20/dozzle:latest",
      replicas: 1,
      healthcheck: {
        test: ["CMD", "/dozzle", "healthcheck"],
        intervalMs: 30_000,
        timeoutMs: 5_000,
        retries: 3,
      },
    };
    const dozzleLive = {
      TaskTemplate: {
        ContainerSpec: {
          Image: "amir20/dozzle:latest",
          Healthcheck: {
            Test: ["CMD", "/dozzle", "healthcheck"],
            Interval: 30_000_000_000,
            Timeout: 5_000_000_000,
            Retries: 3,
          },
        },
      },
      Mode: { Replicated: { Replicas: 1 } },
    };
    expect(equal(dozzle, fromSwarm(dozzleLive))).toBe(true);
  });

  it("absorbs Docker default policies and zero optional values", () => {
    const live = {
      TaskTemplate: {
        ContainerSpec: {
          Image: "nginx",
          Healthcheck: {
            Test: ["CMD", "true"],
            Interval: 5_000_000_000,
            Timeout: 0,
            Retries: 0,
            StartPeriod: 0,
          },
          StopGracePeriod: 10_000_000_000,
        },
        RestartPolicy: { Condition: "any", Delay: 0, MaxAttempts: 0, Window: 0 },
        Networks: [{ Target: "apps", Aliases: [] }, { Target: "internal" }],
      },
      Mode: { Replicated: { Replicas: 1 } },
      UpdateConfig: {
        Parallelism: 1,
        Delay: 5_000_000_000,
        FailureAction: "pause",
        Monitor: 5_000_000_000,
        MaxFailureRatio: 0,
        Order: "stop-first",
      },
      RollbackConfig: {
        Parallelism: 1,
        Delay: 5_000_000_000,
        FailureAction: "pause",
        Monitor: 5_000_000_000,
        MaxFailureRatio: 0,
        Order: "stop-first",
      },
    };

    expect(fromSwarm(live)).toEqual({
      image: "nginx",
      replicas: 1,
      networks: [{ name: "apps" }, { name: "internal" }],
      healthcheck: { test: ["CMD", "true"], intervalMs: 5_000 },
    });
  });

  it("maps network IDs to names when given a mapping and preserves unknown IDs", () => {
    const live = {
      TaskTemplate: {
        ContainerSpec: { Image: "caddy" },
        Networks: [
          { Target: "va7vm7hc76x9od0gm8lqk78be", Aliases: ["caddy", "www"] },
          { Target: "lppoowsn9v6cqotapfx83ibgs" },
          { Target: "unknown-network-id", Aliases: ["legacy"] },
        ],
      },
      Mode: { Replicated: { Replicas: 1 } },
    };

    expect(
      fromSwarm(live, {
        networkNames: {
          va7vm7hc76x9od0gm8lqk78be: "apps",
          lppoowsn9v6cqotapfx83ibgs: "deployer-api",
        },
      }).networks,
    ).toEqual([
      { name: "apps", aliases: ["caddy", "www"] },
      { name: "deployer-api" },
      { name: "unknown-network-id", aliases: ["legacy"] },
    ]);

    // Without a mapping the synchronous default preserves raw targets.
    expect(fromSwarm(live).networks).toEqual([
      { name: "va7vm7hc76x9od0gm8lqk78be", aliases: ["caddy", "www"] },
      { name: "lppoowsn9v6cqotapfx83ibgs" },
      { name: "unknown-network-id", aliases: ["legacy"] },
    ]);
  });

  it("absorbs Docker's default 5s restart delay for implicit and explicit conditions", () => {
    expect(
      fromSwarm({
        TaskTemplate: {
          ContainerSpec: { Image: "nginx" },
          RestartPolicy: { Condition: "any", Delay: 5_000_000_000, MaxAttempts: 0 },
        },
        Mode: { Replicated: { Replicas: 1 } },
      }),
    ).toEqual({ image: "nginx", replicas: 1 });

    expect(
      fromSwarm({
        TaskTemplate: {
          ContainerSpec: { Image: "nginx" },
          RestartPolicy: { Condition: "on-failure", Delay: 5_000_000_000, MaxAttempts: 0 },
        },
        Mode: { Replicated: { Replicas: 1 } },
      }),
    ).toEqual({
      image: "nginx",
      replicas: 1,
      restart: { condition: "on-failure" },
    });
  });

  it("preserves non-default restart delays", () => {
    expect(
      fromSwarm({
        TaskTemplate: {
          ContainerSpec: { Image: "nginx" },
          RestartPolicy: { Condition: "on-failure", Delay: 6_000_000_000, MaxAttempts: 0 },
        },
        Mode: { Replicated: { Replicas: 1 } },
      }),
    ).toEqual({
      image: "nginx",
      replicas: 1,
      restart: { condition: "on-failure", delayMs: 6_000 },
    });
  });

  it("keeps non-default update/rollback/restart fields and drops default ones", () => {
    const live = {
      TaskTemplate: {
        ContainerSpec: { Image: "nginx" },
        RestartPolicy: { Condition: "on-failure", Delay: 5_000_000_000, MaxAttempts: 0, Window: 0 },
      },
      UpdateConfig: {
        Parallelism: 1,
        Delay: 5_000_000_000,
        FailureAction: "rollback",
        Monitor: 5_000_000_000,
        MaxFailureRatio: 0.5,
        Order: "start-first",
      },
      RollbackConfig: {
        Parallelism: 2,
        Delay: 1_000_000_000,
        FailureAction: "continue",
        Monitor: 2_000_000_000,
        MaxFailureRatio: 0,
        Order: "start-first",
      },
    };

    expect(fromSwarm(live)).toEqual({
      image: "nginx",
      replicas: 1,
      restart: { condition: "on-failure" },
      update: { failureAction: "rollback", maxFailureRatio: 0.5, order: "start-first" },
      rollback: {
        parallelism: 2,
        delayMs: 1_000,
        order: "start-first",
        failureAction: "continue",
        monitorMs: 2_000,
      },
    });
  });

  it("maps user mounts back and strips controller file mounts", () => {
    const live: Docker.ServiceSpec = {
      TaskTemplate: {
        ContainerSpec: {
          Image: "nginx",
          Mounts: [
            { Type: "bind", Source: "/data", Target: "/data" },
            {
              Type: "volume",
              Source: "cache",
              Target: "/cache",
              ReadOnly: true,
            },
            {
              Type: "bind",
              Source: "/srv/root/services/caddy/files/hash-Caddyfile",
              Target: "/etc/caddy/Caddyfile",
              ReadOnly: true,
            },
          ],
        },
      },
      Mode: { Replicated: { Replicas: 1 } },
    };

    expect(
      fromSwarm(live, { managedFilesDirectory: "/srv/root/services/caddy/files" }).mounts,
    ).toEqual([
      { type: "bind", source: "/data", target: "/data" },
      { type: "volume", source: "cache", target: "/cache", readOnly: true },
    ]);
    expect(fromSwarm(live).mounts).toEqual([
      { type: "bind", source: "/data", target: "/data" },
      { type: "volume", source: "cache", target: "/cache", readOnly: true },
    ]);
  });

  it("defaults replicas when Docker omits them", () => {
    expect(
      fromSwarm({
        TaskTemplate: { ContainerSpec: { Image: "nginx", Command: [] } },
      }),
    ).toEqual({ image: "nginx", replicas: 1 });
  });

  it("omits logging that matches the effective controller default", () => {
    const defaults = { maxSizeBytes: 20 * 1024 * 1024, maxFiles: 5 };
    const live = {
      TaskTemplate: {
        ContainerSpec: { Image: "nginx" },
        LogDriver: {
          Name: "json-file",
          Options: { "max-size": String(20 * 1024 * 1024), "max-file": "5" },
        },
      },
      Mode: { Replicated: { Replicas: 1 } },
    };
    expect(fromSwarm(live, { loggingDefaults: defaults })).toEqual({
      image: "nginx",
      replicas: 1,
    });
  });

  it("preserves only logging overrides on round-trip", () => {
    const defaults = { maxSizeBytes: 20 * 1024 * 1024, maxFiles: 5 };
    const partial: ServiceConfig = {
      image: "nginx",
      replicas: 1,
      logging: { maxFiles: 2 },
    };
    expect(
      fromSwarm(toSwarm(partial, { loggingDefaults: defaults }), { loggingDefaults: defaults }),
    ).toEqual(partial);

    const custom: ServiceConfig = {
      image: "nginx",
      replicas: 1,
      logging: { maxSizeBytes: 4 * 1024 * 1024, maxFiles: 7 },
    };
    expect(
      fromSwarm(toSwarm(custom, { loggingDefaults: defaults }), { loggingDefaults: defaults }),
    ).toEqual(custom);
  });

  it("normalizes explicit defaults and parses Docker size strings", () => {
    const defaults = { maxSizeBytes: 20 * 1024 * 1024, maxFiles: 5 };
    const explicitDefaults: ServiceConfig = {
      image: "nginx",
      replicas: 1,
      logging: { maxSizeBytes: 20 * 1024 * 1024, maxFiles: 5 },
    };
    expect(
      fromSwarm(toSwarm(explicitDefaults, { loggingDefaults: defaults }), {
        loggingDefaults: defaults,
      }),
    ).toEqual({ image: "nginx", replicas: 1 });

    expect(
      fromSwarm(
        {
          TaskTemplate: {
            ContainerSpec: { Image: "nginx" },
            LogDriver: {
              Name: "json-file",
              Options: { "max-size": "4m", "max-file": "2" },
            },
          },
          Mode: { Replicated: { Replicas: 1 } },
        },
        { loggingDefaults: defaults },
      ),
    ).toEqual({
      image: "nginx",
      replicas: 1,
      logging: { maxSizeBytes: 4 * 1024 * 1024, maxFiles: 2 },
    });
  });
});
