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
    expect(output).toContain("DEPLOYER_STATE_SCRIPT_URL");
  });

  it("installs the forced-command transport and host secrets/state CLIs", async () => {
    const script = await readFile(scriptPath, "utf8");
    expect(script).toContain("apply.mjs");
    expect(script).toContain("/usr/local/bin/deployer-apply.mjs");
    expect(script).toContain("/usr/local/bin/deployer-apply");
    expect(script).toContain("secrets-cli.mjs");
    expect(script).toContain("/usr/local/bin/deployer-secrets.mjs");
    expect(script).toContain("/usr/local/bin/deployer-secrets");
    expect(script).toContain("DEPLOYER_SECRETS_SCRIPT_URL");
    expect(script).toContain("install_secrets_cli");
    expect(script).toContain("state-cli.mjs");
    expect(script).toContain("/usr/local/bin/deployer-state.mjs");
    expect(script).toContain("/usr/local/bin/deployer-state");
    expect(script).toContain("DEPLOYER_STATE_SCRIPT_URL");
    expect(script).toContain("install_state_cli");
    expect(script).toContain('mkdir -p "$DATA_DIR" /src/data /etc/deployer /root/.docker');
    expect(script).toContain('chmod 700 "$DATA_DIR" /root/.docker');
    expect(script).toContain("-v /root/.docker:/root/.docker:ro");
    expect(script).toContain("DEPLOYER_DOCKER_CONFIG=/root/.docker/config.json");
  });

  it("creates the deployer-api overlay network and attaches the controller", async () => {
    const script = await readFile(scriptPath, "utf8");
    expect(script).toContain('DEPLOYER_API_NETWORK="deployer-api"');
    expect(script).toContain("ensure_deployer_network");
    expect(script).toContain(
      'docker network create --driver overlay --attachable "$DEPLOYER_API_NETWORK"',
    );
    expect(script).toMatch(/ensure_swarm\n\s+ensure_deployer_network/);
    expect(script).toContain("attach_controller_to_network");
    expect(script).toContain('docker network connect "$DEPLOYER_API_NETWORK" "$CONTAINER_NAME"');
    expect(script).toContain("-p 127.0.0.1:8787:8787");

    const start = script.indexOf("start_controller() {");
    const run = script.indexOf("docker run -d \\", start);
    const attach = script.indexOf("attach_controller_to_network", run);
    const ready = script.indexOf("local ready=0", run);
    expect(start).toBeGreaterThan(-1);
    expect(run).toBeGreaterThan(start);
    expect(attach).toBeGreaterThan(run);
    expect(ready).toBeGreaterThan(attach);
  });
});

describe("Docker publish workflow", () => {
  it("publishes the controller, runner-base and web images with matching tags", async () => {
    const workflow = await readFile(workflowPath, "utf8");
    expect(workflow).toContain("images: ghcr.io/${{ github.repository }}");
    expect(workflow).toContain("images: ghcr.io/${{ github.repository }}-runner-base");
    expect(workflow).toContain("images: ghcr.io/${{ github.repository }}-web");
    expect(workflow).toContain("docker/runner-base/Dockerfile");
    expect(workflow).toContain("docker/web/Dockerfile");
    expect(workflow).toContain("pnpm build:harness");
  });
});
