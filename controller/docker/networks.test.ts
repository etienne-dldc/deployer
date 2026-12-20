import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { createNetworkManager } from "./networks.ts";

function dockerError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode, json: { message } });
}

interface FakeDockerOptions {
  networks?: { Name: string }[];
  listError?: unknown;
  createError?: unknown;
}

function fakeDocker(options: FakeDockerOptions = {}) {
  const listCalls: unknown[] = [];
  const createCalls: unknown[] = [];
  const docker = {
    listNetworks: async (listOptions?: unknown) => {
      listCalls.push(listOptions);
      if (options.listError !== undefined) throw options.listError;
      return options.networks ?? [];
    },
    createNetwork: async (createOptions: unknown) => {
      createCalls.push(createOptions);
      if (options.createError !== undefined) throw options.createError;
      return {};
    },
  };

  return {
    docker: docker as unknown as Docker,
    listCalls,
    createCalls,
  };
}

describe("createNetworkManager", () => {
  it("returns false without creating when an exact network exists", async () => {
    const fake = fakeDocker({ networks: [{ Name: "apps" }, { Name: "apps2" }] });
    const manager = createNetworkManager(fake.docker);

    await expect(manager.ensure("apps")).resolves.toBe(false);
    expect(fake.listCalls).toEqual([{ filters: { name: ["apps"] } }]);
    expect(fake.createCalls).toEqual([]);
  });

  it("creates an overlay when Docker only returns a substring match", async () => {
    const fake = fakeDocker({ networks: [{ Name: "apps2" }] });
    const manager = createNetworkManager(fake.docker);

    await expect(manager.ensure("apps")).resolves.toBe(true);
    expect(fake.listCalls).toEqual([{ filters: { name: ["apps"] } }]);
    expect(fake.createCalls).toEqual([{ Name: "apps", Driver: "overlay", Attachable: false }]);
  });

  it("sets Attachable only when requested", async () => {
    const withOption = fakeDocker();
    await expect(
      createNetworkManager(withOption.docker).ensure("apps", { attachable: true }),
    ).resolves.toBe(true);
    expect(withOption.createCalls).toEqual([{ Name: "apps", Driver: "overlay", Attachable: true }]);

    const explicitFalse = fakeDocker();
    await expect(
      createNetworkManager(explicitFalse.docker).ensure("apps", { attachable: false }),
    ).resolves.toBe(true);
    expect(explicitFalse.createCalls).toEqual([
      { Name: "apps", Driver: "overlay", Attachable: false },
    ]);

    const omitted = fakeDocker();
    await expect(createNetworkManager(omitted.docker).ensure("apps")).resolves.toBe(true);
    expect(omitted.createCalls).toEqual([{ Name: "apps", Driver: "overlay", Attachable: false }]);
  });

  it("returns false when another caller creates the network first", async () => {
    const conflict = fakeDocker({
      createError: dockerError(409, "network with name apps already exists"),
    });
    await expect(createNetworkManager(conflict.docker).ensure("apps")).resolves.toBe(false);

    const messageOnly = fakeDocker({
      createError: new Error("network with name apps already exists"),
    });
    await expect(createNetworkManager(messageOnly.docker).ensure("apps")).resolves.toBe(false);
  });

  it("rejects invalid names before calling Docker", async () => {
    const fake = fakeDocker();
    const manager = createNetworkManager(fake.docker);

    for (const name of ["", "   ", "bad name", "bad/name", "-apps", "../apps"]) {
      await expect(manager.ensure(name)).rejects.toThrow(/network name/);
    }
    await expect(manager.ensure(42 as unknown as string)).rejects.toThrow(/non-empty/);
    await expect(
      manager.ensure("apps", { attachable: "yes" as unknown as boolean }),
    ).rejects.toThrow(/attachable/);
    expect(fake.listCalls).toEqual([]);
    expect(fake.createCalls).toEqual([]);
  });

  it("propagates errors other than an already-existing race", async () => {
    const listError = dockerError(500, "daemon unavailable");
    const listFake = fakeDocker({ listError });
    await expect(createNetworkManager(listFake.docker).ensure("apps")).rejects.toBe(listError);

    const createError = dockerError(500, "overlay driver unavailable");
    const createFake = fakeDocker({ createError });
    await expect(createNetworkManager(createFake.docker).ensure("apps")).rejects.toBe(createError);
  });
});
