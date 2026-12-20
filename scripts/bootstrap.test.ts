import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const scriptPath = fileURLToPath(new URL("./bootstrap-server.sh", import.meta.url));
const workflowPath = fileURLToPath(
  new URL("../.github/workflows/docker-publish.yml", import.meta.url),
);

describe("bootstrap-server.sh", () => {
  it("passes a bash syntax check", () => {
    expect(() => execFileSync("bash", ["-n", scriptPath])).not.toThrow();
  });

  it("prints usage without running as root", () => {
    const output = execFileSync("bash", [scriptPath, "--help"], { encoding: "utf8" });
    expect(output).toContain("Usage: bootstrap-server.sh");
    expect(output).toContain("DEPLOYER_SSH_PUBLIC_KEY");
  });
});

describe("Docker publish workflow", () => {
  it("publishes the controller and runner-base images with matching tags", async () => {
    const workflow = await readFile(workflowPath, "utf8");
    expect(workflow).toContain("images: ghcr.io/${{ github.repository }}");
    expect(workflow).toContain("images: ghcr.io/${{ github.repository }}-runner-base");
    expect(workflow).toContain("docker/runner-base/Dockerfile");
    expect(workflow).toContain("pnpm build:harness");
  });
});
