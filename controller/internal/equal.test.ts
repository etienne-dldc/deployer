import { describe, expect, it } from "vitest";
import { equal } from "./equal.ts";

const base = {
  image: "traefik/whoami:v1.10",
  replicas: 1,
  command: ["--port", "80"],
  env: [
    { name: "B", value: "2" },
    { name: "A", value: "1" },
  ],
  labels: [
    { name: "zone", value: "eu" },
    { name: "edge.host", value: "hello.example.com" },
  ],
  ports: [
    { target: 443, published: 8443 },
    { target: 80, published: 8080 },
  ],
  networks: [{ name: "apps", aliases: ["hello", "www"] }, { name: "internal" }],
  mounts: [
    { type: "bind" as const, source: "/data/hello", target: "/data" },
    { type: "volume" as const, source: "cache", target: "/cache", readOnly: true },
  ],
  files: [
    { target: "/etc/hello/a.conf", content: "a=1" },
    { target: "/etc/hello/b.conf", content: "b=2", mode: 0o600 },
  ],
  reload: ["reload", "--config", "/etc/hello/a.conf"],
  healthcheck: { test: ["CMD", "true"], intervalMs: 10_000, retries: 3 },
  restart: { condition: "on-failure" as const, maxAttempts: 5 },
  update: { parallelism: 1, order: "start-first" as const, delayMs: 5_000 },
  rollback: { parallelism: 1, order: "stop-first" as const },
  stopGracePeriodMs: 30_000,
};

describe("equal", () => {
  it("compares plain values deeply", () => {
    expect(equal({ a: [1, 2] }, { a: [1, 2] })).toBe(true);
    expect(equal({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
  });

  it("ignores the order of env, labels and ports", () => {
    const reordered = {
      ...base,
      env: [...base.env].reverse(),
      labels: [...base.labels].reverse(),
      ports: [...base.ports].reverse(),
    };

    expect(equal(base, reordered)).toBe(true);
  });

  it("ignores the order of networks, aliases, mounts and files", () => {
    const reordered = {
      ...base,
      networks: [{ name: "internal" }, { name: "apps", aliases: ["www", "hello"] }],
      mounts: [...base.mounts].reverse(),
      files: [...base.files].reverse(),
    };

    expect(equal(base, reordered)).toBe(true);
  });

  it("treats empty and absent optional lists as the same", () => {
    expect(equal({ image: "nginx", replicas: 1 }, { image: "nginx", replicas: 1, env: [] })).toBe(
      true,
    );
    expect(
      equal({ image: "nginx", replicas: 1, command: [] }, { image: "nginx", replicas: 1 }),
    ).toBe(true);
    expect(
      equal(
        {
          image: "nginx",
          replicas: 1,
          networks: [],
          mounts: [],
          files: [],
          reload: [],
        },
        { image: "nginx", replicas: 1 },
      ),
    ).toBe(true);
    expect(
      equal(base, {
        ...base,
        networks: [
          { name: "apps", aliases: ["hello", "www"] },
          { name: "internal", aliases: [] },
        ],
      }),
    ).toBe(true);
  });

  it("keeps command and reload order significant", () => {
    expect(equal(base, { ...base, command: ["80", "--port"] })).toBe(false);
    expect(equal(base, { ...base, reload: [...base.reload].reverse() })).toBe(false);
  });

  it("detects real differences in new config fields", () => {
    expect(equal(base, { ...base, networks: base.networks.slice(1) })).toBe(false);
    expect(
      equal(base, {
        ...base,
        networks: [{ name: "apps", aliases: ["hello", "other"] }, base.networks[1]],
      }),
    ).toBe(false);
    expect(
      equal(base, { ...base, mounts: [{ ...base.mounts[0]!, readOnly: true }, base.mounts[1]!] }),
    ).toBe(false);
    expect(
      equal(base, {
        ...base,
        files: [{ ...base.files[0]!, content: "changed" }, base.files[1]!],
      }),
    ).toBe(false);
    expect(equal(base, { ...base, healthcheck: { test: ["CMD", "false"] } })).toBe(false);
    expect(equal(base, { ...base, restart: { condition: "any" } })).toBe(false);
    expect(equal(base, { ...base, update: { order: "stop-first" } })).toBe(false);
    expect(equal(base, { ...base, rollback: { order: "start-first" } })).toBe(false);
    expect(equal(base, { ...base, stopGracePeriodMs: 10_000 })).toBe(false);
  });

  it("detects real differences", () => {
    expect(equal(base, { ...base, replicas: 2 })).toBe(false);
    expect(equal(base, { ...base, image: "nginx" })).toBe(false);
    expect(equal(base, { ...base, env: [{ name: "A", value: "changed" }, base.env[0]] })).toBe(
      false,
    );
    expect(equal(base, { ...base, labels: [...base.labels, { name: "extra", value: "1" }] })).toBe(
      false,
    );
  });
});
