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
    expect(output).toContain("DEPLOYER_SECRETS_SCRIPT_URL");
  });

  it("installs the forced-command transport and host secrets CLI", async () => {
    const script = await readFile(scriptPath, "utf8");
    expect(script).toContain("apply.mjs");
    expect(script).toContain("/usr/local/bin/deployer-apply.mjs");
    expect(script).toContain("/usr/local/bin/deployer-apply");
    expect(script).toContain("secrets-cli.mjs");
    expect(script).toContain("/usr/local/bin/deployer-secrets.mjs");
    expect(script).toContain("/usr/local/bin/deployer-secrets");
    expect(script).toContain("DEPLOYER_SECRETS_SCRIPT_URL");
    expect(script).toContain("install_secrets_cli");
    expect(script).toContain('mkdir -p "$DATA_DIR" /src/data /etc/deployer /root/.docker');
    expect(script).toContain('chmod 700 "$DATA_DIR" /root/.docker');
    expect(script).toContain("-v /root/.docker:/root/.docker:ro");
    expect(script).toContain("DEPLOYER_DOCKER_CONFIG=/root/.docker/config.json");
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
