import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";

const fromRoot = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const rootPackage = JSON.parse(readFileSync(fromRoot("./package.json"), "utf8")) as {
  version?: unknown;
};
const deployerVersion =
  typeof rootPackage.version === "string" && rootPackage.version.trim() !== ""
    ? rootPackage.version.trim()
    : "0.0.0-dev";
const ssh2Stub = fromRoot("./packages/controller/src/docker/ssh2-stub.ts");
const tsconfig = fromRoot("./tsconfig.json");
const workspaceAlias = {
  "@dldc/deployer-sdk": fromRoot("./packages/sdk/src/index.ts"),
  "@dldc/deployer-api": fromRoot("./packages/api/src/index.ts"),
  "@dldc/deployer-artifact": fromRoot("./packages/artifact/src/index.ts"),
};

export default defineConfig({
  define: {
    __DEPLOYER_VERSION__: JSON.stringify(deployerVersion),
  },

  resolve: {
    alias: workspaceAlias,
  },

  test: {
    include: [
      "packages/api/**/*.test.ts",
      "packages/artifact/**/*.test.ts",
      "packages/cli/**/*.test.ts",
      "packages/sdk/**/*.test.ts",
      "packages/controller/**/*.test.ts",
      "packages/web/**/*.test.ts",
      "scripts/**/*.test.ts",
    ],
    environment: "node",
  },

  fmt: {
    ignorePatterns: [
      "**/*.md",
      ".github/**",
      "build/**",
      "coverage/**",
      "**/dist/**",
      "node_modules/**",
      "pnpm-lock.yaml",
    ],
  },

  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
    rules: {
      "no-explicit-any": "off",
    },
  },

  pack: [
    {
      name: "sdk",
      cwd: fromRoot("./packages/sdk"),
      tsconfig,
      entry: {
        index: "src/index.ts",
      },
      outDir: "dist",
      format: ["esm"],
      dts: true,
      sourcemap: true,
      clean: true,
      deps: {
        onlyImport: ["@dldc/ts-api"],
      },
    },
    {
      name: "controller",
      cwd: fromRoot("./packages/controller"),
      tsconfig,
      entry: {
        main: "src/main.ts",
      },
      outDir: "dist",
      format: ["esm"],
      dts: false,
      sourcemap: true,
      define: {
        __DEPLOYER_VERSION__: JSON.stringify(deployerVersion),
      },
      // The harness builds into dist/harness in parallel (`vp pack`); keep that
      // subdirectory when cleaning the controller output.
      clean: ["dist/**", "!dist/harness", "!dist/harness/**"],
      deps: {
        // The controller image is self-contained: shared runtime dependencies
        // are bundled, and the emitted code must not import an external package.
        alwaysBundle: [
          "@dldc/deployer-artifact",
          "@dldc/ts-api",
          "@dldc/ts-api/*",
          "@dldc/ts-api/transports/http/server",
          "@dldc/ts-api/transports/standard/codecs",
          "@dldc/ts-api/transports/standard/server",
          "@dldc/ts-api/transports/web/builtins",
          "@dldc/ts-api/transports/web/resolvers",
          "@dldc/ts-api/transports/web/server",
          "@dldc/ts-api/transports/web/types",
          "@hono/node-server",
          "@hono/node-server/*",
          "dockerode",
          "dockerode/*",
          "hono",
          "hono/*",
        ],
        onlyBundle: false,
        onlyImport: [],
      },
      alias: {
        // docker-modem imports ssh2 (and its native binding) eagerly; the
        // controller only supports a local Unix socket.
        ssh2: ssh2Stub,
        ...workspaceAlias,
      },
    },
    {
      name: "harness",
      cwd: fromRoot("./packages/controller"),
      tsconfig,
      entry: {
        // The runner image and `HARNESS_PATH` both expect harness.mjs.
        harness: "src/harness.ts",
      },
      outDir: "dist/harness",
      format: ["esm"],
      dts: false,
      sourcemap: true,
      clean: true,
      deps: {
        // Runs inside the runner image: node builtins only.
        alwaysBundle: ["@dldc/deployer-artifact"],
        onlyBundle: false,
        onlyImport: [],
      },
      alias: {
        ...workspaceAlias,
      },
    },
    {
      name: "cli",
      cwd: fromRoot("./packages/cli"),
      tsconfig,
      entry: {
        main: "src/main.ts",
      },
      outDir: "dist",
      format: ["esm"],
      dts: false,
      sourcemap: true,
      clean: true,
      deps: {
        // The published CLI must not depend on anything but node builtins.
        alwaysBundle: ["@dldc/deployer-artifact"],
        onlyBundle: false,
        onlyImport: [],
      },
      alias: {
        ...workspaceAlias,
      },
    },
  ],
});
