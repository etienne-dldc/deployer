declare const __DEPLOYER_VERSION__: string | undefined;

/**
 * Version of the controller bundled into this build.
 *
 * The build defines `__DEPLOYER_VERSION__` from the workspace root
 * `package.json`, so the published controller image reports the release tag
 * version rather than the stale private package version. Tests/dev fall back
 * to a readable dev version when the define is absent.
 */
export function currentControllerVersion(): string {
  const injected = typeof __DEPLOYER_VERSION__ === "string" ? __DEPLOYER_VERSION__.trim() : "";
  return injected === "" ? "0.0.0-dev" : injected;
}
