import { describe, expect, it } from "vitest";
import { parseEnvFile, serializeEnvFile, type EnvVariable } from "./env-file.ts";

describe("env file format", () => {
  it("round-trips metadata comments and values containing equals", () => {
    const variables: EnvVariable[] = [
      {
        name: "ENDPOINT",
        value: "ovh-eu",
        metadata: {
          description: "OVH API endpoint (ovh-eu, ovh-ca)",
          type: "string",
          required: true,
        },
      },
      {
        name: "DATABASE_URL",
        value: "postgres://user:pass=123@localhost:5432/db",
        metadata: {
          description: "Connection URL",
          type: "string",
          secret: true,
          required: true,
          length: 64,
          generate: true,
        },
      },
    ];

    const serialized = serializeEnvFile(variables);
    expect(serialized).toContain("# @description OVH API endpoint (ovh-eu, ovh-ca)");
    expect(serialized).toContain("# @type string");
    expect(serialized).toContain("# @secret");
    expect(serialized).toContain("# @required");
    expect(serialized).toContain("# @length 64");
    expect(serialized).toContain("# @generate");
    expect(serialized).not.toContain("# @secret false");
    expect(parseEnvFile(serialized)).toEqual(variables);
  });

  it("ignores blank lines, comments and invalid variable names", () => {
    const parsed = parseEnvFile(
      [
        "# a plain comment",
        "",
        "# @description First",
        "FIRST=one",
        "",
        "# @type number",
        "123INVALID=two",
        "INVALID-NAME=three",
        "SECOND=a=b=c",
      ].join("\n"),
    );

    expect(parsed).toEqual([
      { name: "FIRST", value: "one", metadata: { description: "First" } },
      { name: "SECOND", value: "a=b=c", metadata: {} },
    ]);
  });

  it("parses explicit boolean flag comments", () => {
    const parsed = parseEnvFile(
      ["# @secret false", "# @required true", "# @generate false", "FLAG=1"].join("\n"),
    );
    expect(parsed).toEqual([
      {
        name: "FLAG",
        value: "1",
        metadata: { secret: false, required: true, generate: false },
      },
    ]);
  });

  it("serializes an empty list to an empty string", () => {
    expect(serializeEnvFile([])).toBe("");
  });
});
