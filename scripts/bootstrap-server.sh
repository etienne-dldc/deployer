#!/usr/bin/env bash
# Bootstrap or update a Linux host for @dldc/deployer.
#
# Run as root (usually via sudo). Safe to re-run: existing data, tokens and
# unrelated authorized_keys entries are preserved unless explicitly overridden.
set -euo pipefail

DEPLOYER_USER="${DEPLOYER_USER:-deployer}"
DATA_DIR="${DEPLOYER_DATA_DIR:-/root/deployer-data}"
CONTROLLER_IMAGE="${DEPLOYER_CONTROLLER_IMAGE:-ghcr.io/etienne-dldc/deployer:latest}"
RUNNER_IMAGE="${DEPLOYER_RUNNER_IMAGE:-ghcr.io/etienne-dldc/deployer-runner-base:latest}"
CONTAINER_NAME="deployer-controller"
DEPLOYER_API_NETWORK="deployer-api"
TOKEN_FILE="/etc/deployer/token"
CONTROLLER_ENV_FILE="/etc/deployer/controller.env"
APPLY_PATH="/usr/local/bin/deployer-apply.mjs"
WRAPPER_PATH="/usr/local/bin/deployer-apply"
FORCED_COMMAND="$WRAPPER_PATH"
SECRETS_CLI_PATH="/usr/local/bin/deployer-secrets.mjs"
SECRETS_WRAPPER_PATH="/usr/local/bin/deployer-secrets"
STATE_CLI_PATH="/usr/local/bin/deployer-state.mjs"
STATE_WRAPPER_PATH="/usr/local/bin/deployer-state"
SSH_PUBLIC_KEY="${DEPLOYER_SSH_PUBLIC_KEY:-}"
LOG_MAX_SIZE="${DEPLOYER_LOG_MAX_SIZE:-10m}"
LOG_MAX_FILES="${DEPLOYER_LOG_MAX_FILES:-3}"
STORAGE_ROOTS="${DEPLOYER_STORAGE_ROOTS:-}"
SSH_KEY_FILE=""
TMP_DIR=""

log() { printf '[deployer-bootstrap] %s\n' "$*"; }
warn() { printf '[deployer-bootstrap] warning: %s\n' "$*" >&2; }
die() {
  printf '[deployer-bootstrap] error: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage: bootstrap-server.sh [options]

Bootstraps Docker Swarm, secrets, the SSH deploy transport, the host secrets
and state CLIs, and the deployer controller on this Linux host. Re-running
updates the controller in place.

Registry credentials: run `docker login <registry>` as root on this host (or
place config.json in /root/.docker). Bootstrap creates /root/.docker (0700)
and mounts it read-only into the controller, which forwards matching auth when
pulling images and creating/updating Swarm services.

Options:
  --ssh-key <public-key>      SSH public key allowed to run deploy/redeploy
  --ssh-key-file <path>       Read the SSH public key from a file
  --user <name>               SSH deploy user (default: deployer)
  -h, --help                  Show this help

Environment:
  DEPLOYER_SSH_PUBLIC_KEY     Same as --ssh-key
  DEPLOYER_USER               Same as --user
  DEPLOYER_DATA_DIR           Controller data dir (default: /root/deployer-data)
  DEPLOYER_TOKEN              Set/rotate the controller bearer token; otherwise
                              generated once and kept in /etc/deployer/token
  DEPLOYER_CONTROLLER_IMAGE   Controller image
                              (default: ghcr.io/etienne-dldc/deployer:latest)
  DEPLOYER_RUNNER_IMAGE       Runner image
                              (default: ghcr.io/etienne-dldc/deployer-runner-base:latest)
  DEPLOYER_LOG_MAX_SIZE       Max size per Docker json-file log (default: 10m);
                              stored in controller.env for managed services/jobs too
  DEPLOYER_LOG_MAX_FILES      Max rotated Docker json-file logs (default: 3);
                              stored in controller.env for managed services/jobs too
  DEPLOYER_STORAGE_ROOTS      Comma-separated absolute allowed host storage roots
                              for ctx.storage (default: /src/data); persisted in
                              controller.env only when supplied
  DEPLOYER_SWARM_ADVERTISE_ADDR  Passed to `docker swarm init --advertise-addr`
  DEPLOYER_SKIP_PULL=1        Use already-local images instead of pulling
  DEPLOYER_NODE_VERSION       Node.js major to install when missing (default: 26)
  DEPLOYER_NODE_BASE_URL      Node.js dist mirror (default: https://nodejs.org/dist)
  DEPLOYER_APPLY_SCRIPT_URL   apply.mjs URL used by the curl | bash form
  DEPLOYER_SECRETS_SCRIPT_URL secrets-cli.mjs URL used by the curl | bash form
  DEPLOYER_STATE_SCRIPT_URL   state-cli.mjs URL used by the curl | bash form
EOF
}

parse_args() {
  while (($# > 0)); do
    case "$1" in
      --ssh-key)
        [[ $# -ge 2 ]] || die "--ssh-key needs a value"
        SSH_PUBLIC_KEY="$2"
        shift 2
        ;;
      --ssh-key-file)
        [[ $# -ge 2 ]] || die "--ssh-key-file needs a value"
        SSH_KEY_FILE="$2"
        shift 2
        ;;
      --user)
        [[ $# -ge 2 ]] || die "--user needs a value"
        DEPLOYER_USER="$2"
        shift 2
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *)
        die "unknown argument: $1 (try --help)"
        ;;
    esac
  done
}

validate_config() {
  [[ "${EUID:-$(id -u)}" -eq 0 ]] || die "must run as root (use sudo)"
  [[ "$DEPLOYER_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "invalid user name: $DEPLOYER_USER"
  [[ "$DATA_DIR" == /* ]] || die "DEPLOYER_DATA_DIR must be an absolute path"
  DATA_DIR="${DATA_DIR%/}"
  [[ -n "$DATA_DIR" && "$DATA_DIR" != "/" ]] || die "DEPLOYER_DATA_DIR cannot be /"
  [[ -n "$CONTROLLER_IMAGE" ]] || die "DEPLOYER_CONTROLLER_IMAGE cannot be empty"
  [[ -n "$RUNNER_IMAGE" ]] || die "DEPLOYER_RUNNER_IMAGE cannot be empty"
  [[ -n "$LOG_MAX_SIZE" ]] || die "DEPLOYER_LOG_MAX_SIZE cannot be empty"
  [[ -n "$LOG_MAX_FILES" ]] || die "DEPLOYER_LOG_MAX_FILES cannot be empty"

  if [[ -n "$SSH_KEY_FILE" ]]; then
    [[ -r "$SSH_KEY_FILE" ]] || die "cannot read SSH public key file: $SSH_KEY_FILE"
    SSH_PUBLIC_KEY="$(tr -d '\r' < "$SSH_KEY_FILE" | awk 'NF { print; exit }')"
  fi
}

ensure_tmp() {
  if [[ -z "$TMP_DIR" ]]; then
    TMP_DIR="$(mktemp -d)"
  fi
}

ensure_docker() {
  command -v docker >/dev/null 2>&1 ||
    die "Docker is not installed. Install Docker Engine first (for example: curl -fsSL https://get.docker.com | sh), then re-run."

  if ! docker info >/dev/null 2>&1; then
    if command -v systemctl >/dev/null 2>&1; then
      log "Docker daemon is not running; trying systemctl start docker"
      systemctl start docker >/dev/null 2>&1 || true
      for ((i = 0; i < 20; i++)); do
        docker info >/dev/null 2>&1 && break
        sleep 1
      done
    fi
    docker info >/dev/null 2>&1 ||
      die "Docker daemon is not running. Start it (for example: systemctl start docker) and re-run."
  fi
  log "Docker is available"
}

ensure_swarm() {
  local state control
  state="$(docker info --format '{{.Swarm.LocalNodeState}}' 2>/dev/null || true)"
  case "$state" in
    active)
      control="$(docker info --format '{{.Swarm.ControlAvailable}}' 2>/dev/null || true)"
      [[ "$control" == "true" ]] ||
        die "Docker Swarm is active but this node is not a manager; deployer needs a Swarm manager."
      log "Docker Swarm is already active"
      ;;
    inactive)
      log "Initializing Docker Swarm"
      if [[ -n "${DEPLOYER_SWARM_ADVERTISE_ADDR:-}" ]]; then
        docker swarm init --task-history-limit 1 --advertise-addr "$DEPLOYER_SWARM_ADVERTISE_ADDR" >/dev/null
      else
        docker swarm init --task-history-limit 1 >/dev/null
      fi
      log "Docker Swarm initialized"
      ;;
    *)
      die "Docker Swarm state is '${state:-unknown}'; expected active or inactive."
      ;;
  esac
}

ensure_deployer_network() {
  if docker network inspect "$DEPLOYER_API_NETWORK" >/dev/null 2>&1; then
    log "Docker overlay network $DEPLOYER_API_NETWORK is already present"
    return
  fi
  log "Creating attachable overlay network $DEPLOYER_API_NETWORK"
  docker network create --driver overlay --attachable "$DEPLOYER_API_NETWORK" >/dev/null
}

ensure_paths() {
  mkdir -p "$DATA_DIR" /src/data /etc/deployer /root/.docker
  chmod 700 "$DATA_DIR" /root/.docker
  chmod 755 /etc/deployer /src/data
  log "Host paths ready: $DATA_DIR, /src/data, /etc/deployer, /root/.docker"
}

ensure_user() {
  if ! id -u "$DEPLOYER_USER" >/dev/null 2>&1; then
    command -v useradd >/dev/null 2>&1 || die "useradd is required to create $DEPLOYER_USER"
    useradd --create-home --shell /bin/bash "$DEPLOYER_USER"
    log "Created user $DEPLOYER_USER"
  fi

  local shell home
  shell="$(getent passwd "$DEPLOYER_USER" | cut -d: -f7 || true)"
  if [[ "$shell" == */nologin || "$shell" == */false ]]; then
    if command -v usermod >/dev/null 2>&1; then
      usermod --shell /bin/bash "$DEPLOYER_USER"
      log "Set shell for $DEPLOYER_USER to /bin/bash"
    else
      warn "$DEPLOYER_USER has shell $shell; SSH forced commands may be rejected."
    fi
  fi

  DEPLOYER_GROUP="$(id -gn "$DEPLOYER_USER")"
  home="$(getent passwd "$DEPLOYER_USER" | cut -d: -f6 || true)"
  DEPLOYER_HOME="${home:-/home/$DEPLOYER_USER}"
  if [[ ! -d "$DEPLOYER_HOME" ]]; then
    install -d -m 755 -o "$DEPLOYER_USER" -g "$DEPLOYER_GROUP" "$DEPLOYER_HOME"
  fi
}

node_is_supported() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' >/dev/null 2>&1
}

install_node() {
  local major="${DEPLOYER_NODE_VERSION:-26}"
  local base="${DEPLOYER_NODE_BASE_URL:-https://nodejs.org/dist}"
  local arch file expected actual name
  case "$(uname -m)" in
    x86_64 | amd64) arch="x64" ;;
    aarch64 | arm64) arch="arm64" ;;
    armv7l) arch="armv7l" ;;
    *) die "unsupported architecture $(uname -m); install Node.js >= 20 manually and re-run" ;;
  esac

  command -v curl >/dev/null 2>&1 || die "curl is required to install Node.js automatically; install Node.js >= 20 and re-run"
  command -v tar >/dev/null 2>&1 || die "tar is required to install Node.js automatically"
  ensure_tmp
  log "Installing Node.js ${major}.x (linux-${arch}) into /usr/local/lib/nodejs"
  curl -fsSL "$base/latest-v${major}.x/SHASUMS256.txt" -o "$TMP_DIR/SHASUMS256.txt" ||
    die "cannot download Node.js checksums from $base"

  file="$(awk -v suffix="linux-${arch}.tar.gz" '$2 ~ suffix "$" { print $2; exit }' "$TMP_DIR/SHASUMS256.txt")"
  [[ -n "$file" ]] || die "could not find linux-${arch} in Node.js SHASUMS256.txt"
  expected="$(awk -v file="$file" '$2 == file { print $1; exit }' "$TMP_DIR/SHASUMS256.txt")"
  curl -fsSL "$base/latest-v${major}.x/$file" -o "$TMP_DIR/$file" ||
    die "cannot download Node.js tarball $file"

  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$TMP_DIR/$file" | awk '{ print $1 }')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$TMP_DIR/$file" | awk '{ print $1 }')"
  else
    die "sha256sum or shasum is required to verify the Node.js download"
  fi
  [[ "$actual" == "$expected" ]] || die "Node.js tarball checksum mismatch"

  name="${file%.tar.gz}"
  install -d -m 755 /usr/local/lib/nodejs /usr/local/bin
  rm -rf "/usr/local/lib/nodejs/$name"
  tar -xzf "$TMP_DIR/$file" -C /usr/local/lib/nodejs || die "could not extract $file"
  ln -sfn "/usr/local/lib/nodejs/$name/bin/node" /usr/local/bin/node
  ln -sfn "/usr/local/lib/nodejs/$name/bin/npm" /usr/local/bin/npm
  ln -sfn "/usr/local/lib/nodejs/$name/bin/npx" /usr/local/bin/npx
  export PATH="/usr/local/bin:$PATH"
  hash -r
}

ensure_node() {
  if ! node_is_supported; then
    install_node
  fi
  NODE_BIN="$(command -v node 2>/dev/null || true)"
  if [[ -z "$NODE_BIN" && -x /usr/local/bin/node ]]; then
    NODE_BIN="/usr/local/bin/node"
  fi
  [[ -n "$NODE_BIN" ]] || die "Node.js >= 20 is required but could not be found after install"
  node_is_supported || die "Node.js >= 20 is required; found $("$NODE_BIN" --version 2>/dev/null || printf unknown)"
  log "Node.js available at $NODE_BIN ($("$NODE_BIN" --version))"
}

install_node_script() {
  local name="$1" url="$2" destination="$3" wrapper="$4" description="$5"
  local script_path="${BASH_SOURCE[0]:-}" script_dir="" source
  if [[ -n "$script_path" && -f "$script_path" ]]; then
    script_dir="$(cd -- "$(dirname -- "$script_path")" && pwd)"
  fi

  if [[ -n "$script_dir" && -f "$script_dir/$name" ]]; then
    source="$script_dir/$name"
  else
    source="$url"
  fi

  if [[ "$source" == http://* || "$source" == https://* ]]; then
    command -v curl >/dev/null 2>&1 || die "curl is required to download $name"
    ensure_tmp
    curl -fsSL "$source" -o "$TMP_DIR/$name" || die "cannot download $name from $source"
    source="$TMP_DIR/$name"
  fi
  [[ -f "$source" ]] || die "cannot find $name at $source"

  install -m 0755 -o root -g root "$source" "$destination"
  ensure_tmp
  printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$NODE_BIN" "$destination" > "$TMP_DIR/$name-wrapper"
  install -m 0755 -o root -g root "$TMP_DIR/$name-wrapper" "$wrapper"
  log "Installed $description at $wrapper"
}

install_apply_script() {
  install_node_script \
    "apply.mjs" \
    "${DEPLOYER_APPLY_SCRIPT_URL:-https://raw.githubusercontent.com/etienne-dldc/deployer/main/scripts/apply.mjs}" \
    "$APPLY_PATH" \
    "$WRAPPER_PATH" \
    "forced-command transport"
}

install_secrets_cli() {
  install_node_script \
    "secrets-cli.mjs" \
    "${DEPLOYER_SECRETS_SCRIPT_URL:-https://raw.githubusercontent.com/etienne-dldc/deployer/main/scripts/secrets-cli.mjs}" \
    "$SECRETS_CLI_PATH" \
    "$SECRETS_WRAPPER_PATH" \
    "secrets CLI"
}

install_state_cli() {
  install_node_script \
    "state-cli.mjs" \
    "${DEPLOYER_STATE_SCRIPT_URL:-https://raw.githubusercontent.com/etienne-dldc/deployer/main/scripts/state-cli.mjs}" \
    "$STATE_CLI_PATH" \
    "$STATE_WRAPPER_PATH" \
    "state CLI"
}

write_token() {
  local token="" tmp_token tmp_env
  if [[ -n "${DEPLOYER_TOKEN:-}" ]]; then
    token="$DEPLOYER_TOKEN"
    log "Using DEPLOYER_TOKEN from the environment"
  elif [[ -f "$TOKEN_FILE" ]]; then
    token="$(tr -d '\r\n' < "$TOKEN_FILE")"
  fi

  if [[ -z "$token" ]]; then
    if command -v openssl >/dev/null 2>&1; then
      token="$(openssl rand -hex 32)"
    else
      token="$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')"
    fi
    log "Generated a new DEPLOYER_TOKEN"
  fi
  if [[ "$token" == *$'\n'* || "$token" == *$'\r'* ]]; then
    die "DEPLOYER_TOKEN must be a single line"
  fi

  tmp_token="$(mktemp /etc/deployer/token.XXXXXX)"
  printf '%s\n' "$token" > "$tmp_token"
  chown "$DEPLOYER_USER:$DEPLOYER_GROUP" "$tmp_token"
  chmod 600 "$tmp_token"
  mv -f "$tmp_token" "$TOKEN_FILE"

  tmp_env="$(mktemp /etc/deployer/controller.env.XXXXXX)"
  {
    printf 'DEPLOYER_TOKEN=%s\n' "$token"
    printf 'DEPLOYER_DATA_DIR=%s\n' "$DATA_DIR"
    printf 'DEPLOYER_RUNNER_IMAGE=%s\n' "$RUNNER_IMAGE"
    printf 'PORT=8787\n'
    printf 'HOST=0.0.0.0\n'
    printf 'DOCKER_SOCKET=/var/run/docker.sock\n'
    printf 'DEPLOYER_DOCKER_CONFIG=/root/.docker/config.json\n'
    printf 'DEPLOYER_LOG_MAX_SIZE=%s\n' "$LOG_MAX_SIZE"
    printf 'DEPLOYER_LOG_MAX_FILES=%s\n' "$LOG_MAX_FILES"
    if [[ -n "$STORAGE_ROOTS" ]]; then
      printf 'DEPLOYER_STORAGE_ROOTS=%s\n' "$STORAGE_ROOTS"
    fi
  } > "$tmp_env"
  chown root:root "$tmp_env"
  chmod 600 "$tmp_env"
  mv -f "$tmp_env" "$CONTROLLER_ENV_FILE"
  log "Token stored at $TOKEN_FILE (0600, owner $DEPLOYER_USER)"
}

install_ssh_key() {
  local auth_dir="$DEPLOYER_HOME/.ssh"
  local auth_file="$auth_dir/authorized_keys"
  install -d -m 700 -o "$DEPLOYER_USER" -g "$DEPLOYER_GROUP" "$auth_dir"

  if [[ -z "$SSH_PUBLIC_KEY" ]]; then
    if [[ -s "$auth_file" ]]; then
      chown "$DEPLOYER_USER:$DEPLOYER_GROUP" "$auth_file"
      chmod 600 "$auth_file"
      log "Preserving existing authorized_keys for $DEPLOYER_USER"
    else
      warn "No SSH public key supplied (--ssh-key or DEPLOYER_SSH_PUBLIC_KEY) and $auth_file is empty; SSH deploy transport is not configured yet."
    fi
    return
  fi

  if [[ "$SSH_PUBLIC_KEY" == *$'\n'* || "$SSH_PUBLIC_KEY" == *$'\r'* ]]; then
    die "SSH public key must be a single line"
  fi
  SSH_PUBLIC_KEY="$(printf '%s' "$SSH_PUBLIC_KEY" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  if ! printf '%s\n' "$SSH_PUBLIC_KEY" |
    grep -Eq '^(ssh-[A-Za-z0-9-]+|ecdsa-sha2-[A-Za-z0-9-]+|sk-[A-Za-z0-9@.-]+)[[:space:]]+[A-Za-z0-9+/=]+([[:space:]].*)?$'; then
    die "invalid SSH public key"
  fi

  local key_type key_blob auth_line tmp_auth
  read -r key_type key_blob _ <<< "$SSH_PUBLIC_KEY"
  auth_line="restrict,command=\"$FORCED_COMMAND\" $key_type $key_blob deployer"
  tmp_auth="$(mktemp "$auth_dir/authorized_keys.XXXXXX")"
  if [[ -f "$auth_file" ]]; then
    awk -v keytype="$key_type" -v keyblob="$key_blob" -v canonical="$auth_line" '
      {
        matchline = 0
        for (i = 1; i <= NF; i++) {
          if ($i == keytype && $(i + 1) == keyblob) {
            matchline = 1
            break
          }
        }
        if (!matchline) {
          print
        } else if ($0 == canonical && !kept) {
          print
          kept = 1
        }
      }
      END {
        if (!kept) print canonical
      }
    ' "$auth_file" > "$tmp_auth"
  else
    printf '%s\n' "$auth_line" > "$tmp_auth"
  fi
  chown "$DEPLOYER_USER:$DEPLOYER_GROUP" "$tmp_auth"
  chmod 600 "$tmp_auth"
  if [[ -f "$auth_file" ]] && cmp -s "$auth_file" "$tmp_auth"; then
    rm -f "$tmp_auth"
    chown "$DEPLOYER_USER:$DEPLOYER_GROUP" "$auth_file"
    chmod 600 "$auth_file"
  else
    mv -f "$tmp_auth" "$auth_file"
  fi
  log "Authorized deploy key for $DEPLOYER_USER (forced command $FORCED_COMMAND)"
}

pull_image() {
  local image="$1"
  if [[ "${DEPLOYER_SKIP_PULL:-}" == "1" ]]; then
    docker image inspect "$image" >/dev/null 2>&1 ||
      die "DEPLOYER_SKIP_PULL=1 but image $image is not available locally"
    log "Using local image $image"
    return
  fi
  if ! docker pull "$image" >/dev/null; then
    if docker image inspect "$image" >/dev/null 2>&1; then
      warn "cannot pull $image; using the local image"
    else
      die "cannot pull $image (if it is private, run 'docker login ghcr.io' first)"
    fi
  else
    log "Pulled $image"
  fi
}

attach_controller_to_network() {
  if docker network inspect -f '{{range .Containers}}{{.Name}} {{end}}' \
    "$DEPLOYER_API_NETWORK" 2>/dev/null |
    tr ' ' '\n' | grep -Fxq "$CONTAINER_NAME"; then
    log "Controller is already attached to $DEPLOYER_API_NETWORK"
    return
  fi
  log "Attaching controller $CONTAINER_NAME to $DEPLOYER_API_NETWORK"
  docker network connect "$DEPLOYER_API_NETWORK" "$CONTAINER_NAME" >/dev/null
}

start_controller() {
  pull_image "$CONTROLLER_IMAGE"
  pull_image "$RUNNER_IMAGE"

  if docker container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
    log "Replacing existing controller container $CONTAINER_NAME"
    docker stop -t 30 "$CONTAINER_NAME" >/dev/null 2>&1 || true
    docker rm -f "$CONTAINER_NAME" >/dev/null
  else
    log "Starting controller container $CONTAINER_NAME"
  fi

  docker run -d \
    --name "$CONTAINER_NAME" \
    --restart unless-stopped \
    --label com.deployer.managed=true \
    --log-driver json-file \
    --log-opt "max-size=$LOG_MAX_SIZE" \
    --log-opt "max-file=$LOG_MAX_FILES" \
    -p 127.0.0.1:8787:8787 \
    --env-file "$CONTROLLER_ENV_FILE" \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v /root/.docker:/root/.docker:ro \
    -v "$DATA_DIR:$DATA_DIR" \
    "$CONTROLLER_IMAGE" >/dev/null

  attach_controller_to_network

  local ready=0 state
  for ((i = 0; i < 60; i++)); do
    if "$NODE_BIN" -e 'fetch("http://127.0.0.1:8787/status").then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))' >/dev/null 2>&1; then
      ready=1
      break
    fi
    state="$(docker container inspect -f '{{.State.Status}}' "$CONTAINER_NAME" 2>/dev/null || true)"
    if [[ "$state" == "exited" || "$state" == "dead" ]]; then
      break
    fi
    sleep 1
  done
  if [[ "$ready" != "1" ]]; then
    docker logs --tail 80 "$CONTAINER_NAME" >&2 || true
    die "controller did not become healthy at http://127.0.0.1:8787/status"
  fi
  log "Controller is healthy at http://127.0.0.1:8787/status"
}

main() {
  parse_args "$@"
  validate_config
  ensure_docker
  ensure_swarm
  ensure_deployer_network
  ensure_paths
  ensure_user
  ensure_node
  install_apply_script
  install_secrets_cli
  install_state_cli
  write_token
  install_ssh_key
  start_controller
  log "Bootstrap complete"
  log "  controller container: $CONTAINER_NAME ($CONTROLLER_IMAGE)"
  log "  deployer-api network: $DEPLOYER_API_NETWORK (attachable)"
  log "  runner image:         $RUNNER_IMAGE"
  log "  data dir:             $DATA_DIR"
  log "  token file:           $TOKEN_FILE (0600, owner $DEPLOYER_USER)"
  log "  ssh user:             $DEPLOYER_USER (forced command $FORCED_COMMAND)"
  log "  secrets CLI:          $SECRETS_WRAPPER_PATH (reads $TOKEN_FILE)"
  log "  state CLI:            $STATE_WRAPPER_PATH (reads $TOKEN_FILE)"
  log "Next: configure DNS and GitHub Actions secrets, then push a deploy package."
}

main "$@"
