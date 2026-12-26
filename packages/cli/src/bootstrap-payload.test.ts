import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const scriptPath = fileURLToPath(new URL("./bootstrap-server.sh", import.meta.url));
const dockerfilePath = fileURLToPath(new URL("../../../Dockerfile", import.meta.url));
const workflowPath = fileURLToPath(
  new URL("../../../.github/workflows/docker-publish.yml", import.meta.url),
);

describe("bootstrap-server.sh payload", () => {
  it("passes a bash syntax check", () => {
    expect(() => execFileSync("bash", ["-n", scriptPath])).not.toThrow();
  });

  it("describes CLI invocation and streams usage without running as root", () => {
    const output = execFileSync("bash", [scriptPath, "--help"], { encoding: "utf8" });
    expect(output).toContain("npx @dldc/deployer-cli bootstrap --host <host>");
    expect(output).toContain("streamed over SSH by the CLI");
    expect(output).toContain("DEPLOYER_SSH_PUBLIC_KEY");
    expect(output).toContain("--admin-ssh-key");
    expect(output).toContain("--admin-ssh-key-file");
    expect(output).toContain("--controller-image");
    expect(output).toContain("--runner-image");
    expect(output).toContain("--data-dir");
    expect(output).toContain("--env-name");
    expect(output).toContain("--env-kind");
    expect(output).toContain("--env-color");
    expect(output).toContain("DEPLOYER_ENV_NAME");
    expect(output).toContain("DEPLOYER_ENV_KIND");
    expect(output).toContain("DEPLOYER_ENV_COLOR");
    expect(output).toContain("--skip-pull");
    expect(output).toContain("DEPLOYER_ADMIN_SSH_PUBLIC_KEY");
    expect(output).not.toContain("bootstrap-server.sh");
    expect(output).not.toContain("curl | bash");
    expect(output).not.toContain("DEPLOYER_NODE_VERSION");
    expect(output).not.toContain("DEPLOYER_NODE_BASE_URL");
    expect(output).not.toContain("DEPLOYER_APPLY_SCRIPT_URL");
    expect(output).not.toContain("DEPLOYER_SECRETS_SCRIPT_URL");
    expect(output).not.toContain("DEPLOYER_STATE_SCRIPT_URL");
  });

  it("accepts CLI-passed configuration flags without a token argv flag", async () => {
    const script = await readFile(scriptPath, "utf8");
    expect(script).toContain("--controller-image)");
    expect(script).toContain('CONTROLLER_IMAGE="$2"');
    expect(script).toContain("--runner-image)");
    expect(script).toContain('RUNNER_IMAGE="$2"');
    expect(script).toContain("--data-dir)");
    expect(script).toContain("--env-name)");
    expect(script).toContain('ENV_NAME="$2"');
    expect(script).toContain("--env-kind)");
    expect(script).toContain('ENV_KIND="$2"');
    expect(script).toContain("--env-color)");
    expect(script).toContain('ENV_COLOR="$2"');
    expect(script).toContain("DEPLOYER_ENV_NAME=%s\\n");
    expect(script).toContain("DEPLOYER_ENV_KIND=%s\\n");
    expect(script).toContain("DEPLOYER_ENV_COLOR=%s\\n");
    expect(script).toContain("load_existing_env_identity");
    expect(script).toContain("sed -n 's/^DEPLOYER_ENV_NAME=//p'");
    expect(script).toContain("DEPLOYER_ENV_NAME must not contain control characters");
    expect(script).toContain("DEPLOYER_ENV_KIND must be development");
    expect(script).toContain("DEPLOYER_ENV_COLOR must be red");
    expect(script).toContain("--log-max-size)");
    expect(script).toContain("--log-max-files)");
    expect(script).toContain("--storage-roots)");
    expect(script).toContain("--swarm-advertise-addr)");
    expect(script).toContain("--skip-pull)");
    expect(script).not.toContain("--token");
    expect(script).not.toContain("bootstrap-server.sh");
  });

  it("does not install Node.js or deployer scripts on the host", async () => {
    const script = await readFile(scriptPath, "utf8");
    expect(script).not.toContain("install_node");
    expect(script).not.toContain("ensure_node");
    expect(script).not.toContain("install_node_script");
    expect(script).not.toContain("install_apply_script");
    expect(script).not.toContain("install_secrets_cli");
    expect(script).not.toContain("install_state_cli");
    expect(script).not.toContain("NODE_BIN");
    expect(script).not.toContain("node_is_supported");
    expect(script).not.toContain("DEPLOYER_NODE_VERSION");
    expect(script).not.toContain("DEPLOYER_NODE_BASE_URL");
    expect(script).not.toContain("DEPLOYER_APPLY_SCRIPT_URL");
    expect(script).not.toContain("DEPLOYER_SECRETS_SCRIPT_URL");
    expect(script).not.toContain("DEPLOYER_STATE_SCRIPT_URL");
    expect(script).not.toContain("/usr/local/bin/");
    expect(script).not.toContain('fetch("http://127.0.0.1:8787/status")');
  });

  it("wires distinct deploy and admin forced commands via restricted sudo", async () => {
    const script = await readFile(scriptPath, "utf8");
    expect(script).toContain('SUDOERS_FILE="/etc/sudoers.d/deployer-apply"');
    expect(script).toContain(
      'FORCED_COMMAND="$SUDO_BIN -n $DOCKER_BIN exec -i -e SSH_ORIGINAL_COMMAND $CONTAINER_NAME deployer-apply"',
    );
    expect(script).toContain(
      'ADMIN_FORCED_COMMAND="$SUDO_BIN -n $DOCKER_BIN exec -i -e SSH_ORIGINAL_COMMAND $CONTAINER_NAME deployer-admin"',
    );
    expect(script).toContain(
      'rule_deploy="$DOCKER_BIN exec -i -e SSH_ORIGINAL_COMMAND $CONTAINER_NAME deployer-apply"',
    );
    expect(script).toContain(
      'rule_admin="$DOCKER_BIN exec -i -e SSH_ORIGINAL_COMMAND $CONTAINER_NAME deployer-admin"',
    );
    expect(script).toContain('Defaults:%s env_keep += "SSH_ORIGINAL_COMMAND"');
    expect(script).toContain("NOPASSWD:");
    expect(script).toContain("install_sudoers_rule");
    expect(script).toContain('"$VISUDO_BIN" -cf "$tmp"');
    expect(script).toContain('restrict,command=\\"$FORCED_COMMAND\\"');
    expect(script).toContain('restrict,command=\\"$ADMIN_FORCED_COMMAND\\"');
    expect(script).toContain("ensure_host_tools");
    expect(script).toContain('deployer-admin"');
    expect(script).toContain("SSH_ORIGINAL_COMMAND $CONTAINER_NAME deployer-apply");
  });

  it("supports admin key options/env, rejects duplicate keys and updates idempotently", async () => {
    const script = await readFile(scriptPath, "utf8");
    expect(script).toContain('ADMIN_SSH_PUBLIC_KEY="${DEPLOYER_ADMIN_SSH_PUBLIC_KEY:-}"');
    expect(script).toContain("--admin-ssh-key)");
    expect(script).toContain("--admin-ssh-key-file)");
    expect(script).toContain("ADMIN_SSH_KEY_FILE");
    expect(script).toContain("cannot read admin SSH public key file");
    expect(script).toContain('normalize_ssh_public_key "$ADMIN_SSH_PUBLIC_KEY" "admin"');
    expect(script).toContain(
      "deploy and admin SSH public keys must be different; use separate keys for deploy/redeploy and admin commands",
    );
    expect(script).toContain("authorized_key_has_marker");
    expect(script).toContain("upsert_authorized_key");
    expect(script).toContain("if ($0 == canonical && !kept)");
    expect(script).toContain("if (!kept) print canonical");
    expect(script).toContain('if [[ -f "$auth_file" ]] && cmp -s "$auth_file" "$tmp_auth"');
    expect(script).toContain('mv -f "$tmp_auth" "$auth_file"');
    expect(script).toContain('mv -f "$tmp" "$SUDOERS_FILE"');
  });

  it("uses curl for the controller health check and mounts the token read-only", async () => {
    const script = await readFile(scriptPath, "utf8");
    expect(script).toContain("command -v curl");
    expect(script).toContain("curl -fsS --max-time 5 http://127.0.0.1:8787/status");
    expect(script).toContain('-v "$TOKEN_FILE:$TOKEN_FILE:ro"');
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

describe("controller Dockerfile", () => {
  it("bakes the CLI entrypoints into the runtime image", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    const runtime = dockerfile.slice(dockerfile.indexOf("FROM node:26-slim AS runtime"));
    expect(runtime).toContain("COPY --chmod=0755 scripts/apply.mjs /usr/local/bin/deployer-apply");
    expect(runtime).toContain("COPY --chmod=0755 scripts/admin.mjs /usr/local/bin/deployer-admin");
    expect(runtime).toContain(
      "COPY --chmod=0755 scripts/secrets-cli.mjs /usr/local/bin/deployer-secrets",
    );
    expect(runtime).toContain(
      "COPY --chmod=0755 scripts/state-cli.mjs /usr/local/bin/deployer-state",
    );
    expect(runtime).toContain('CMD ["node", "dist/main.mjs"]');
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
