import { describe, expect, it } from "vitest";
import {
  compareSemver,
  controllerImageForVersion,
  isAtLeastRelease,
  isNewerRelease,
  parseReleaseTag,
  selectLatestReleaseVersion,
  TRUSTED_CONTROLLER_REPOSITORY,
} from "./version.ts";

describe("release tag parsing and comparison", () => {
  it("accepts only exact major.minor.patch release tags", () => {
    expect(parseReleaseTag("0.8.0")).toEqual({ major: 0, minor: 8, patch: 0 });
    expect(parseReleaseTag("10.20.30")).toEqual({ major: 10, minor: 20, patch: 30 });
    for (const invalid of [
      "latest",
      "main",
      "0.8",
      "v0.8.0",
      "01.2.3",
      "0.8.0-rc.1",
      "0.8.0+build",
      "",
    ]) {
      expect(parseReleaseTag(invalid)).toBeNull();
    }
    expect(parseReleaseTag(42 as unknown as string)).toBeNull();
  });

  it("compares versions numerically and picks the highest exact release", () => {
    expect(compareSemver({ major: 0, minor: 10, patch: 0 }, { major: 0, minor: 9, patch: 9 })).toBe(
      1,
    );
    expect(compareSemver({ major: 1, minor: 0, patch: 0 }, { major: 1, minor: 0, patch: 0 })).toBe(
      0,
    );
    expect(
      selectLatestReleaseVersion([
        "main",
        "latest",
        "0.8",
        "0.8.0",
        "0.9.9",
        "0.10.0",
        "1.0.0-rc.1",
        "01.0.0",
      ]),
    ).toBe("0.10.0");
    expect(selectLatestReleaseVersion(["main", "latest", "0.8"])).toBeNull();
    expect(selectLatestReleaseVersion([])).toBeNull();
  });

  it("only treats valid newer releases as updates", () => {
    expect(isNewerRelease("0.8.0", "0.9.0")).toBe(true);
    expect(isNewerRelease("0.8.0", "0.8.0")).toBe(false);
    expect(isNewerRelease("0.8.0", "0.7.9")).toBe(false);
    expect(isNewerRelease("0.0.0-dev", "0.9.0")).toBe(false);
    expect(isNewerRelease("0.8.0", "latest")).toBe(false);

    expect(isAtLeastRelease("0.9.0", "0.9.0")).toBe(true);
    expect(isAtLeastRelease("0.10.0", "0.9.9")).toBe(true);
    expect(isAtLeastRelease("0.8.0", "0.9.0")).toBe(false);
    expect(isAtLeastRelease("0.0.0-dev", "0.9.0")).toBe(false);
  });

  it("builds image references only for validated release tags of the trusted repository", () => {
    expect(controllerImageForVersion("0.9.0")).toBe(`${TRUSTED_CONTROLLER_REPOSITORY}:0.9.0`);
    expect(() => controllerImageForVersion("latest")).toThrow(/invalid controller release/);
    expect(() => controllerImageForVersion("ghcr.io/other/app:1.0.0")).toThrow(
      /invalid controller release/,
    );
  });
});
