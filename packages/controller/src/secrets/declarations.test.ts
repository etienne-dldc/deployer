import { describe, expect, it } from "vitest";
import {
  generateSecretValue,
  normalizeDeclaration,
  normalizeDeclarations,
  normalizeSecretValue,
} from "./declarations.ts";

function declaration(partial: Parameters<typeof normalizeDeclaration>[0]) {
  return normalizeDeclaration(partial);
}

describe("secret declarations", () => {
  it("applies the documented defaults", () => {
    expect(normalizeDeclaration({})).toEqual({
      type: "string",
      secret: true,
      required: true,
      generate: false,
    });
  });

  it("normalizes a full declaration and a boolean default", () => {
    expect(
      normalizeDeclaration({
        description: "Enabled flag",
        type: "boolean",
        secret: false,
        required: false,
        generate: false,
        defaultValue: "TRUE",
      }),
    ).toEqual({
      description: "Enabled flag",
      type: "boolean",
      secret: false,
      required: false,
      generate: false,
      defaultValue: "true",
    });

    expect(normalizeDeclaration({ type: "string", length: 16, generate: true })).toEqual({
      type: "string",
      secret: true,
      required: true,
      length: 16,
      generate: true,
    });
  });

  it("rejects invalid declaration fields", () => {
    expect(() => normalizeDeclaration(null)).toThrow(/declaration must be an object/);
    expect(() => normalizeDeclaration({ foo: "bar" })).toThrow(/unknown declaration field/);
    expect(() => normalizeDeclaration({ type: "date" })).toThrow(/type must be one of/);
    expect(() => normalizeDeclaration({ type: null })).toThrow(/type must be one of/);
    expect(() => normalizeDeclaration({ secret: "false" })).toThrow(/secret must be a boolean/);
    expect(() => normalizeDeclaration({ required: 1 })).toThrow(/required must be a boolean/);
    expect(() => normalizeDeclaration({ generate: "yes" })).toThrow(/generate must be a boolean/);
    expect(() => normalizeDeclaration({ description: 42 })).toThrow(/description must be a string/);
    expect(() => normalizeDeclaration({ description: "a\nb" })).toThrow(/description must not/);
  });

  it("rejects invalid length, generate and defaultValue combinations", () => {
    expect(() => normalizeDeclaration({ length: 0 })).toThrow(/length must be a positive integer/);
    expect(() => normalizeDeclaration({ length: 1.5 })).toThrow(
      /length must be a positive integer/,
    );
    expect(() => normalizeDeclaration({ type: "number", length: 4 })).toThrow(
      /length is only supported for type "string"/,
    );
    expect(() => normalizeDeclaration({ type: "number", generate: true })).toThrow(
      /generate is only supported for type "string"/,
    );
    expect(() => normalizeDeclaration({ defaultValue: "x" })).toThrow(
      /defaultValue requires secret: false/,
    );
    expect(() =>
      normalizeDeclaration({ type: "number", secret: false, defaultValue: "nope" }),
    ).toThrow(/defaultValue must be a number/);
    expect(() =>
      normalizeDeclaration({ type: "string", secret: false, length: 4, defaultValue: "abc" }),
    ).toThrow(/defaultValue must be exactly 4 characters/);
    expect(() => normalizeDeclaration({ secret: false, defaultValue: "a\nb" })).toThrow(
      /defaultValue must not contain newlines/,
    );
  });

  it("rejects unsafe group and variable names", () => {
    for (const group of ["", ".hidden", "../evil", "a/b", "a\\b", "bad name", "-bad"]) {
      expect(() => normalizeDeclarations({ [group]: {} })).toThrow(/invalid secret group name/);
    }
    for (const name of ["", "1BAD", "bad-name", "a.b", "A B"]) {
      expect(() => normalizeDeclarations({ caddy: { [name]: {} } })).toThrow(
        /invalid secret variable name/,
      );
    }

    expect(
      Object.keys(
        normalizeDeclarations({
          "pop9-api": { database__connection__password: {}, _PRIVATE: {}, lower: {} },
        })["pop9-api"]!,
      ),
    ).toEqual(["database__connection__password", "_PRIVATE", "lower"]);
  });

  it("handles a __proto__ variable name as an own property", () => {
    const declarations = normalizeDeclarations({ caddy: { ["__proto__"]: {} } });
    expect(Object.hasOwn(declarations.caddy!, "__proto__")).toBe(true);
    expect(Object.keys(declarations.caddy!)).toEqual(["__proto__"]);
  });
});

describe("secret values", () => {
  it("validates strings, exact lengths, numbers, booleans and JSON", () => {
    expect(normalizeSecretValue(declaration({}), "hello")).toBe("hello");
    expect(normalizeSecretValue(declaration({ length: 5 }), "abcde")).toBe("abcde");
    expect(() => normalizeSecretValue(declaration({ length: 5 }), "abcd")).toThrow(
      /must be exactly 5 characters/,
    );
    expect(normalizeSecretValue(declaration({ type: "number" }), "1.50")).toBe("1.50");
    expect(() => normalizeSecretValue(declaration({ type: "number" }), "abc")).toThrow(
      /must be a number/,
    );
    expect(normalizeSecretValue(declaration({ type: "boolean" }), "TRUE")).toBe("true");
    expect(normalizeSecretValue(declaration({ type: "boolean" }), "on")).toBe("true");
    expect(normalizeSecretValue(declaration({ type: "boolean" }), "1")).toBe("true");
    expect(normalizeSecretValue(declaration({ type: "boolean" }), "off")).toBe("false");
    expect(normalizeSecretValue(declaration({ type: "boolean" }), "0")).toBe("false");
    expect(() => normalizeSecretValue(declaration({ type: "boolean" }), "yes")).toThrow(
      /must be a boolean/,
    );
    expect(normalizeSecretValue(declaration({ type: "json" }), '{"a": 1}')).toBe('{"a": 1}');
    expect(() => normalizeSecretValue(declaration({ type: "json" }), "{")).toThrow(
      /must be valid JSON/,
    );
  });

  it("rejects newlines, carriage returns and NUL bytes", () => {
    for (const value of ["a\nb", "a\rb", "a\0b"]) {
      expect(() => normalizeSecretValue(declaration({}), value)).toThrow(
        /must not contain newlines, carriage returns or NUL bytes/,
      );
    }
  });

  it("generates alphanumeric values of the requested length", () => {
    expect(generateSecretValue()).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(generateSecretValue(64)).toMatch(/^[A-Za-z0-9]{64}$/);
    expect(generateSecretValue(16)).not.toBe(generateSecretValue(16));
  });
});
