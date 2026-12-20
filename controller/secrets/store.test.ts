import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SecretDeclarations } from "../../sdk/context.ts";
import { SecretNotFoundError, SecretValidationError } from "./errors.ts";
import { SecretsStore } from "./store.ts";

describe("SecretsStore", () => {
  let directory: string;
  let secretsDir: string;
  let store: SecretsStore;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "deployer-secrets-"));
    secretsDir = join(directory, "secrets");
    store = new SecretsStore(secretsDir);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("returns an empty view before any declarations exist", async () => {
    await expect(store.view()).resolves.toEqual({
      groups: [],
      missing: [],
      undeclared: [],
    });
  });

  it("resolves stored, default and generated values and persists generated once", async () => {
    const declarations: SecretDeclarations = {
      caddy: {
        OVH_ENDPOINT: {
          description: "OVH API endpoint (ovh-eu, ovh-ca)",
          type: "string",
          secret: false,
          defaultValue: "ovh-eu",
        },
        GENERATED: {
          description: "Generated key",
          generate: true,
          length: 16,
        },
        OPTIONAL: { required: false },
      },
    };

    const first = await store.ensure(declarations);
    expect(first.generated).toEqual(["caddy/GENERATED"]);
    expect(first.undeclared).toEqual([]);
    expect(first.values.caddy?.OVH_ENDPOINT).toBe("ovh-eu");
    expect(first.values.caddy?.OPTIONAL).toBeUndefined();
    const generated = first.values.caddy?.GENERATED;
    expect(generated).toMatch(/^[A-Za-z0-9]{16}$/);

    const envFile = await readFile(join(secretsDir, "caddy.env"), "utf8");
    expect(envFile).toContain(`GENERATED=${generated}`);
    expect(envFile).not.toContain("OVH_ENDPOINT=");
    expect(envFile).not.toContain("OPTIONAL=");
    expect(envFile).toContain("# @description Generated key");
    expect(envFile).toContain("# @type string");
    expect(envFile).toContain("# @secret");
    expect(envFile).toContain("# @required");
    expect(envFile).toContain("# @length 16");
    expect(envFile).toContain("# @generate");

    expect((await stat(secretsDir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(secretsDir, "caddy.env"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(secretsDir, "declarations.json"))).mode & 0o777).toBe(0o600);
    expect((await readdir(secretsDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    const second = await store.ensure(declarations);
    expect(second.generated).toEqual([]);
    expect(second.values.caddy?.GENERATED).toBe(generated);
    expect(second.values.caddy?.OVH_ENDPOINT).toBe("ovh-eu");

    const changedDefault = await store.ensure({
      caddy: {
        ...declarations.caddy,
        OVH_ENDPOINT: {
          ...declarations.caddy!.OVH_ENDPOINT!,
          defaultValue: "ovh-ca",
        },
      },
    });
    expect(changedDefault.values.caddy?.OVH_ENDPOINT).toBe("ovh-ca");
  });

  it("writes declarations before resolving values and reports all missing secrets", async () => {
    const declarations: SecretDeclarations = {
      caddy: {
        OVH_ENDPOINT: {
          description: "OVH API endpoint (ovh-eu, ovh-ca)",
          secret: false,
          defaultValue: "ovh-eu",
        },
        OVH_APPLICATION_KEY: {
          description: "OVH API application key (for DNS-01 challenge)",
        },
        OVH_APPLICATION_SECRET: {},
        GENERATED: { generate: true, length: 8 },
      },
    };

    await expect(store.ensure(declarations)).rejects.toThrow(
      [
        "missing required secrets (2):",
        "  caddy/OVH_APPLICATION_KEY   OVH API application key (for DNS-01 challenge)",
        "  caddy/OVH_APPLICATION_SECRET",
        "Set them with: PUT /api/secrets/<group>/<NAME>",
      ].join("\n"),
    );

    const view = await new SecretsStore(secretsDir).view();
    expect(view.missing).toEqual(["caddy/OVH_APPLICATION_KEY", "caddy/OVH_APPLICATION_SECRET"]);
    expect(
      view.groups[0]?.variables.find((variable) => variable.name === "OVH_ENDPOINT"),
    ).toMatchObject({ status: "default", value: "ovh-eu" });
    expect(
      view.groups[0]?.variables.find((variable) => variable.name === "GENERATED"),
    ).toMatchObject({ status: "set" });

    const envFile = await readFile(join(secretsDir, "caddy.env"), "utf8");
    expect(envFile).toContain("GENERATED=");
    expect(envFile).not.toContain("OVH_ENDPOINT=");

    await store.setValue("caddy", "OVH_APPLICATION_KEY", "key");
    await store.setValue("caddy", "OVH_APPLICATION_SECRET", "secret");
    const resolved = await store.ensure(declarations);
    expect(resolved.values.caddy?.OVH_APPLICATION_KEY).toBe("key");
    expect(resolved.values.caddy?.OVH_APPLICATION_SECRET).toBe("secret");
    expect(resolved.generated).toEqual([]);
  });

  it("validates normalized values and boolean text on every ensure", async () => {
    const declarations: SecretDeclarations = {
      app: {
        FLAG: { type: "boolean", secret: false, required: false },
        NUMBER: { type: "number", secret: false, required: false },
        JSON: { type: "json", secret: false, required: false },
        EXACT: { type: "string", length: 5, secret: false, required: false },
      },
    };
    await store.ensure(declarations);

    await expect(store.setValue("app", "FLAG", "TRUE")).resolves.toMatchObject({
      status: "set",
      value: "true",
    });
    await expect(store.setValue("app", "NUMBER", "1.50")).resolves.toMatchObject({
      status: "set",
      value: "1.50",
    });
    await expect(store.setValue("app", "JSON", '{"a": 1}')).resolves.toMatchObject({
      status: "set",
      value: '{"a": 1}',
    });
    await expect(store.setValue("app", "EXACT", "abcde")).resolves.toMatchObject({
      status: "set",
      value: "abcde",
    });

    await expect(store.setValue("app", "FLAG", "yes")).rejects.toThrow(/must be a boolean/);
    await expect(store.setValue("app", "NUMBER", "abc")).rejects.toThrow(/must be a number/);
    await expect(store.setValue("app", "JSON", "{")).rejects.toThrow(/must be valid JSON/);
    await expect(store.setValue("app", "EXACT", "abcd")).rejects.toThrow(
      /must be exactly 5 characters/,
    );
    await expect(store.setValue("app", "EXACT", "ab\ncd")).rejects.toThrow(/newlines/);

    const snapshot = await store.ensure(declarations);
    expect(snapshot.values.app).toEqual({
      EXACT: "abcde",
      FLAG: "true",
      JSON: '{"a": 1}',
      NUMBER: "1.50",
    });
    const envFile = await readFile(join(secretsDir, "app.env"), "utf8");
    expect(envFile).toContain("FLAG=true");
    expect(envFile).toContain("NUMBER=1.50");
    expect(envFile).toContain('JSON={"a": 1}');
    expect(envFile).toContain("EXACT=abcde");
  });

  it("preserves undeclared values and their metadata", async () => {
    await store.ensure({
      caddy: {
        KEEP: { description: "Old description", secret: false, required: false },
        DROP: { description: "Dropped", secret: false, required: false },
      },
    });
    await store.setValue("caddy", "KEEP", "keep-value");
    await store.setValue("caddy", "DROP", "dsn=a=b");

    const snapshot = await store.ensure({
      caddy: {
        KEEP: { description: "New description", secret: false, required: false },
      },
    });
    expect(snapshot.values).toEqual({ caddy: { KEEP: "keep-value" } });
    expect(snapshot.undeclared).toEqual(["caddy/DROP"]);

    const envFile = await readFile(join(secretsDir, "caddy.env"), "utf8");
    expect(envFile).toContain("DROP=dsn=a=b");
    expect(envFile).toContain("# @description Dropped");
    expect(envFile).toContain("# @description New description");
    expect(envFile).toContain("KEEP=keep-value");

    const droppedGroup = await store.ensure({});
    expect(droppedGroup.values).toEqual({});
    expect(droppedGroup.undeclared).toEqual(["caddy/DROP", "caddy/KEEP"]);
    await expect(readFile(join(secretsDir, "caddy.env"), "utf8")).resolves.toBe(envFile);

    const view = await store.view();
    expect(view.groups).toEqual([]);
    expect(view.undeclared).toEqual(["caddy/DROP", "caddy/KEEP"]);
  });

  it("supports delete defaults, generate overwrites and all-or-nothing bulk updates", async () => {
    const declarations: SecretDeclarations = {
      caddy: {
        ENDPOINT: {
          description: "Endpoint",
          secret: false,
          defaultValue: "ovh-eu",
        },
        TOKEN: { secret: false, required: false },
        COUNT: { type: "number", secret: false, required: false },
        GENERATED: { secret: false, generate: true, length: 10 },
      },
    };
    const first = await store.ensure(declarations);
    const initialGenerated = first.values.caddy?.GENERATED;
    expect(initialGenerated).toMatch(/^[A-Za-z0-9]{10}$/);

    await expect(store.setValue("caddy", "TOKEN", "tok")).resolves.toMatchObject({
      status: "set",
      value: "tok",
    });
    await expect(store.deleteValue("caddy", "TOKEN")).resolves.toMatchObject({
      status: "missing",
    });
    await store.setValue("caddy", "ENDPOINT", "custom");
    await expect(store.deleteValue("caddy", "ENDPOINT")).resolves.toMatchObject({
      status: "default",
      value: "ovh-eu",
    });
    expect(await readFile(join(secretsDir, "caddy.env"), "utf8")).not.toContain("ENDPOINT=");

    const regenerated = await store.generateValue("caddy", "GENERATED");
    expect(regenerated).toMatchObject({ name: "GENERATED", status: "set" });
    expect(regenerated.value).toMatch(/^[A-Za-z0-9]{10}$/);
    expect(regenerated.value).not.toBe(initialGenerated);

    await expect(store.generateValue("caddy", "TOKEN")).rejects.toThrow(
      /not declared with generate: true/,
    );
    await expect(store.generateValue("caddy", "UNKNOWN")).rejects.toBeInstanceOf(
      SecretNotFoundError,
    );

    const bulk = await store.setGroup("caddy", { TOKEN: "new-token", COUNT: "42" });
    expect(bulk.variables.find((variable) => variable.name === "TOKEN")).toMatchObject({
      status: "set",
      value: "new-token",
    });
    expect(bulk.variables.find((variable) => variable.name === "COUNT")).toMatchObject({
      status: "set",
      value: "42",
    });

    const beforeFailure = await readFile(join(secretsDir, "caddy.env"), "utf8");
    await expect(
      store.setGroup("caddy", { TOKEN: "changed", COUNT: "not-a-number" }),
    ).rejects.toBeInstanceOf(SecretValidationError);
    await expect(
      store.setGroup("caddy", { TOKEN: "changed", MISSING: "x" }),
    ).rejects.toBeInstanceOf(SecretNotFoundError);
    await expect(readFile(join(secretsDir, "caddy.env"), "utf8")).resolves.toBe(beforeFailure);

    const reloaded = await new SecretsStore(secretsDir).view();
    expect(
      reloaded.groups[0]?.variables.find((variable) => variable.name === "TOKEN"),
    ).toMatchObject({
      status: "set",
      value: "new-token",
    });
    expect(
      reloaded.groups[0]?.variables.find((variable) => variable.name === "GENERATED"),
    ).toMatchObject({ status: "set", value: regenerated.value });
  });

  it("serializes concurrent updates without losing writes", async () => {
    const declarations: SecretDeclarations = {
      app: Object.fromEntries(
        Array.from({ length: 10 }, (_, index) => [
          `VAR_${String(index)}`,
          { secret: false, required: false },
        ]),
      ),
    };
    await store.ensure(declarations);

    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        store.setValue("app", `VAR_${String(index)}`, `value-${String(index)}`),
      ),
    );

    const view = await store.view();
    for (let index = 0; index < 10; index += 1) {
      expect(
        view.groups[0]?.variables.find((variable) => variable.name === `VAR_${String(index)}`),
      ).toMatchObject({ status: "set", value: `value-${String(index)}` });
    }
  });

  it("rejects invalid stored values on ensure after persisting declarations", async () => {
    await store.ensure({
      app: { VALUE: { secret: false, required: false } },
    });
    await store.setValue("app", "VALUE", "not-a-number");

    await expect(
      store.ensure({
        app: { VALUE: { type: "number", secret: false, required: false } },
      }),
    ).rejects.toThrow(/app\/VALUE: value must be a number/);
  });
});
