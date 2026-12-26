#!/usr/bin/env bash
# Remote bootstrap payload for `deployer bootstrap --host <host>`.
#
# This file is streamed over SSH stdin to bash (or `sudo -n bash`) by the
# deployer CLI; it is not a standalone installer and is never installed on the
# host. Safe to re-run: existing data, tokens and unrelated authorized_keys
# entries are preserved unless explicitly overridden.
set -euo pipefail

DEPLOYER_USER="${DEPLOYER_USER:-deployer}"
DATA_DIR="${DEPLOYER_DATA_DIR:-/root/deployer-data}"
CONTROLLER_IMAGE="${DEPLOYER_CONTROLLER_IMAGE:-ghcr.io/etienne-dldc/deployer:latest}"
RUNNER_IMAGE="${DEPLOYER_RUNNER_IMAGE:-ghcr.io/etienne-dldc/deployer-runner-base:latest}"
CONTAINER_NAME="deployer-controller"
DEPLOYER_API_NETWORK="deployer-api"
TOKEN_FILE="/etc/deployer/token"
CONTROLLER_ENV_FILE="/etc/deployer/controller.env"
SUDOERS_FILE="/etc/sudoers.d/deployer-apply"
SSH_PUBLIC_KEY="${DEPLOYER_SSH_PUBLIC_KEY:-}"
ADMIN_SSH_PUBLIC_KEY="${DEPLOYER_ADMIN_SSH_PUBLIC_KEY:-}"
ENV_NAME="${DEPLOYER_ENV_NAME:-}"
ENV_KIND="${DEPLOYER_ENV_KIND:-}"
ENV_COLOR="${DEPLOYER_ENV_COLOR:-}"
LOG_MAX_SIZE="${DEPLOYER_LOG_MAX_SIZE:-10m}"
LOG_MAX_FILES="${DEPLOYER_LOG_MAX_FILES:-3}"
STORAGE_ROOTS="${DEPLOYER_STORAGE_ROOTS:-}"
SSH_KEY_FILE=""
ADMIN_SSH_KEY_FILE=""
DOCKER_BIN=""
SUDO_BIN=""
VISUDO_BIN=""
FORCED_COMMAND=""
ADMIN_FORCED_COMMAND=""
NORMALIZED_KEY=""

log() { printf '[deployer-bootstrap] %s\n' "$*"; }
warn() { printf '[deployer-bootstrap] warning: %s\n' "$*" >&2; }
die() {
  printf '[deployer-bootstrap] error: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Deployer bootstrap remote payload (streamed over SSH by the CLI).

Run this from your workstation instead of invoking this file directly:

  npx @dldc/deployer-cli bootstrap --host <host> [options]

The CLI handles SSH login, key creation, prerequisite checks, copying only the
public keys to a temporary directory, streaming this payload to bash (or sudo -n
bash), cleanup, and next-step instructions.

This payload bootstraps Docker Swarm, the controller data/token setup, the SSH
deploy transport, and the deployer controller on the Linux host. Re-running
updates the controller in place.

The deployer CLI entrypoints (deployer-apply, deployer-admin, deployer-secrets,
deployer-state) are baked into the controller image and run inside the
controller container. Bootstrap installs no Node.js runtime or deployer scripts
on the host.

Registry credentials: run `docker login <registry>` as root on this host (or
place config.json in /root/.docker). Bootstrap creates /root/.docker (0700)
and mounts it read-only into the controller, which forwards matching auth when
pulling images and creating/updating Swarm services.

Remote options (normally passed by the CLI):
  --ssh-key <public-key>      SSH public key allowed to run deploy/redeploy only
  --ssh-key-file <path>       Read the deploy SSH public key from a file
  --admin-ssh-key <key>       SSH public key allowed to run secrets/state admin
                              commands through deployer-admin (use a separate key)
  --admin-ssh-key-file <path> Read the admin SSH public key from a file
  --user <name>               SSH deploy user (default: deployer)
  --controller-image <image>  Controller image
                              (default: ghcr.io/etienne-dldc/deployer:latest)
  --runner-image <image>      Runner image
                              (default: ghcr.io/etienne-dldc/deployer-runner-base:latest)
  --data-dir <path>           Controller data dir (default: /root/deployer-data)
  --env-name <name>           Environment display name (up to 32 chars)
  --env-kind <kind>           Environment kind: development, staging, production,
                              or custom
  --env-color <color>         Environment color: red, amber, blue, green, gray,
                              purple, or #rrggbb
  --log-max-size <size>       Max size per Docker json-file log (default: 10m)
  --log-max-files <n>         Max rotated Docker json-file logs (default: 3)
  --storage-roots <paths>     Comma-separated absolute allowed host storage roots
                              for ctx.storage (default: /src/data)
  --swarm-advertise-addr <addr> Passed to `docker swarm init --advertise-addr`
  --skip-pull                 Use already-local images instead of pulling
  -h, --help                  Show this help

Environment:
  DEPLOYER_SSH_PUBLIC_KEY     Same as --ssh-key
  DEPLOYER_ADMIN_SSH_PUBLIC_KEY  Same as --admin-ssh-key
  DEPLOYER_USER               Same as --user
  DEPLOYER_DATA_DIR           Controller data dir (default: /root/deployer-data)
  DEPLOYER_ENV_NAME           Same as --env-name; persisted in controller.env
  DEPLOYER_ENV_KIND           Same as --env-kind; persisted in controller.env
  DEPLOYER_ENV_COLOR          Same as --env-color; persisted in controller.env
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
      --admin-ssh-key)
        [[ $# -ge 2 ]] || die "--admin-ssh-key needs a value"
        ADMIN_SSH_PUBLIC_KEY="$2"
        shift 2
        ;;
      --admin-ssh-key-file)
        [[ $# -ge 2 ]] || die "--admin-ssh-key-file needs a value"
        ADMIN_SSH_KEY_FILE="$2"
        shift 2
        ;;
      --user)
        [[ $# -ge 2 ]] || die "--user needs a value"
        DEPLOYER_USER="$2"
        shift 2
        ;;
      --controller-image)
        [[ $# -ge 2 ]] || die "--controller-image needs a value"
        CONTROLLER_IMAGE="$2"
        shift 2
        ;;
      --runner-image)
        [[ $# -ge 2 ]] || die "--runner-image needs a value"
        RUNNER_IMAGE="$2"
        shift 2
        ;;
      --data-dir)
        [[ $# -ge 2 ]] || die "--data-dir needs a value"
        DATA_DIR="$2"
        shift 2
        ;;
      --env-name)
        [[ $# -ge 2 ]] || die "--env-name needs a value"
        ENV_NAME="$2"
        shift 2
        ;;
      --env-kind)
        [[ $# -ge 2 ]] || die "--env-kind needs a value"
        ENV_KIND="$2"
        shift 2
        ;;
      --env-color)
        [[ $# -ge 2 ]] || die "--env-color needs a value"
        ENV_COLOR="$2"
        shift 2
        ;;
      --log-max-size)
        [[ $# -ge 2 ]] || die "--log-max-size needs a value"
        LOG_MAX_SIZE="$2"
        shift 2
        ;;
      --log-max-files)
        [[ $# -ge 2 ]] || die "--log-max-files needs a value"
        LOG_MAX_FILES="$2"
        shift 2
        ;;
      --storage-roots)
        [[ $# -ge 2 ]] || die "--storage-roots needs a value"
        STORAGE_ROOTS="$2"
        shift 2
        ;;
      --swarm-advertise-addr)
        [[ $# -ge 2 ]] || die "--swarm-advertise-addr needs a value"
        DEPLOYER_SWARM_ADVERTISE_ADDR="$2"
        shift 2
        ;;
      --skip-pull)
        DEPLOYER_SKIP_PULL="1"
        shift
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

  if [[ -n "$ENV_NAME" ]]; then
    if [[ "$ENV_NAME" == *[[:cntrl:]]* ]]; then
      die "DEPLOYER_ENV_NAME must not contain control characters"
    fi
    ENV_NAME="$(printf '%s' "$ENV_NAME" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/[[:space:]][[:space:]]*/ /g')"
    if [[ -n "$ENV_NAME" ]]; then
      ((${#ENV_NAME} <= 32)) || die "DEPLOYER_ENV_NAME must be at most 32 characters"
    fi
  fi
  if [[ -n "$ENV_KIND" ]]; then
    ENV_KIND="$(printf '%s' "$ENV_KIND" | tr '[:upper:]' '[:lower:]' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    case "$ENV_KIND" in
      development | staging | production | custom) ;;
      *) die "DEPLOYER_ENV_KIND must be development, staging, production, or custom" ;;
    esac
  fi
  if [[ -n "$ENV_COLOR" ]]; then
    ENV_COLOR="$(printf '%s' "$ENV_COLOR" | tr '[:upper:]' '[:lower:]' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    if [[ ! "$ENV_COLOR" =~ ^(red|amber|blue|green|gray|purple|#[0-9a-f]{6})$ ]]; then
      die "DEPLOYER_ENV_COLOR must be red, amber, blue, green, gray, purple, or #rrggbb"
    fi
  fi

  if [[ -n "$SSH_KEY_FILE" ]]; then
    [[ -r "$SSH_KEY_FILE" ]] || die "cannot read SSH public key file: $SSH_KEY_FILE"
    SSH_PUBLIC_KEY="$(tr -d '\r' < "$SSH_KEY_FILE" | awk 'NF { print; exit }')"
  fi
  if [[ -n "$ADMIN_SSH_KEY_FILE" ]]; then
    [[ -r "$ADMIN_SSH_KEY_FILE" ]] || die "cannot read admin SSH public key file: $ADMIN_SSH_KEY_FILE"
    ADMIN_SSH_PUBLIC_KEY="$(tr -d '\r' < "$ADMIN_SSH_KEY_FILE" | awk 'NF { print; exit }')"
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
  DOCKER_BIN="$(command -v docker)"
  [[ "$DOCKER_BIN" == /* ]] || die "could not resolve an absolute path for the docker binary"
  log "Docker is available at $DOCKER_BIN"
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

ensure_host_tools() {
  command -v curl >/dev/null 2>&1 ||
    die "curl is required for bootstrap health checks; install curl and re-run"

  SUDO_BIN="$(command -v sudo 2>/dev/null || true)"
  [[ -n "$SUDO_BIN" && "$SUDO_BIN" == /* ]] ||
    die "sudo is required for the restricted SSH forced command; install sudo and re-run"

  VISUDO_BIN="$(command -v visudo 2>/dev/null || true)"
  if [[ -z "$VISUDO_BIN" && -x /usr/sbin/visudo ]]; then
    VISUDO_BIN="/usr/sbin/visudo"
  fi
  [[ -n "$VISUDO_BIN" && "$VISUDO_BIN" == /* ]] ||
    die "visudo is required to validate the restricted sudoers rule; install sudo and re-run"

  [[ -n "$DOCKER_BIN" ]] || die "Docker path was not resolved"
  FORCED_COMMAND="$SUDO_BIN -n $DOCKER_BIN exec -i -e SSH_ORIGINAL_COMMAND $CONTAINER_NAME deployer-apply"
  ADMIN_FORCED_COMMAND="$SUDO_BIN -n $DOCKER_BIN exec -i -e SSH_ORIGINAL_COMMAND $CONTAINER_NAME deployer-admin"
}

install_sudoers_rule() {
  local tmp rule_deploy rule_admin
  rule_deploy="$DOCKER_BIN exec -i -e SSH_ORIGINAL_COMMAND $CONTAINER_NAME deployer-apply"
  rule_admin="$DOCKER_BIN exec -i -e SSH_ORIGINAL_COMMAND $CONTAINER_NAME deployer-admin"
  install -d -m 755 /etc/sudoers.d
  tmp="$(mktemp /etc/sudoers.d/deployer-apply.XXXXXX)"
  {
    printf '# Managed by deployer bootstrap (CLI).\n'
    printf '# Allows %s only to run the containerized deployer-apply and deployer-admin forced commands.\n' "$DEPLOYER_USER"
    printf 'Defaults:%s env_keep += "SSH_ORIGINAL_COMMAND"\n' "$DEPLOYER_USER"
    printf '%s ALL=(root) NOPASSWD: %s\n' "$DEPLOYER_USER" "$rule_deploy"
    printf '%s ALL=(root) NOPASSWD: %s\n' "$DEPLOYER_USER" "$rule_admin"
  } > "$tmp"
  chown root:root "$tmp"
  chmod 440 "$tmp"
  if ! "$VISUDO_BIN" -cf "$tmp" >/dev/null 2>&1; then
    rm -f "$tmp"
    die "generated sudoers rule failed validation; check sudo is installed correctly"
  fi
  mv -f "$tmp" "$SUDOERS_FILE"
  chown root:root "$SUDOERS_FILE"
  chmod 440 "$SUDOERS_FILE"
  log "Installed restricted sudoers rules at $SUDOERS_FILE (docker exec deployer-apply and deployer-admin only)"
}

load_existing_env_identity() {
  [[ -f "$CONTROLLER_ENV_FILE" ]] || return 0
  if [[ -z "$ENV_NAME" ]]; then
    ENV_NAME="$(sed -n 's/^DEPLOYER_ENV_NAME=//p' "$CONTROLLER_ENV_FILE" | tail -n 1)"
  fi
  if [[ -z "$ENV_KIND" ]]; then
    ENV_KIND="$(sed -n 's/^DEPLOYER_ENV_KIND=//p' "$CONTROLLER_ENV_FILE" | tail -n 1)"
  fi
  if [[ -z "$ENV_COLOR" ]]; then
    ENV_COLOR="$(sed -n 's/^DEPLOYER_ENV_COLOR=//p' "$CONTROLLER_ENV_FILE" | tail -n 1)"
  fi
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
    if [[ -n "$ENV_NAME" ]]; then
      printf 'DEPLOYER_ENV_NAME=%s\n' "$ENV_NAME"
    fi
    if [[ -n "$ENV_KIND" ]]; then
      printf 'DEPLOYER_ENV_KIND=%s\n' "$ENV_KIND"
    fi
    if [[ -n "$ENV_COLOR" ]]; then
      printf 'DEPLOYER_ENV_COLOR=%s\n' "$ENV_COLOR"
    fi
    if [[ -n "$STORAGE_ROOTS" ]]; then
      printf 'DEPLOYER_STORAGE_ROOTS=%s\n' "$STORAGE_ROOTS"
    fi
  } > "$tmp_env"
  chown root:root "$tmp_env"
  chmod 600 "$tmp_env"
  mv -f "$tmp_env" "$CONTROLLER_ENV_FILE"
  log "Token stored at $TOKEN_FILE (0600, owner $DEPLOYER_USER)"
}

normalize_ssh_public_key() {
  local key="$1" label="$2"
  if [[ "$key" == *$'\n'* || "$key" == *$'\r'* ]]; then
    die "$label SSH public key must be a single line"
  fi
  key="$(printf '%s' "$key" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  if ! printf '%s\n' "$key" |
    grep -Eq '^(ssh-[A-Za-z0-9-]+|ecdsa-sha2-[A-Za-z0-9-]+|sk-[A-Za-z0-9@.-]+)[[:space:]]+[A-Za-z0-9+/=]+([[:space:]].*)?$'; then
    die "invalid $label SSH public key"
  fi
  NORMALIZED_KEY="$key"
}

upsert_authorized_key() {
  local auth_dir="$1" auth_file="$2" key_type="$3" key_blob="$4"
  local canonical="$5" tmp_auth
  tmp_auth="$(mktemp "$auth_dir/authorized_keys.XXXXXX")"
  if [[ -f "$auth_file" ]]; then
    awk -v keytype="$key_type" -v keyblob="$key_blob" -v canonical="$canonical" '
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
    printf '%s\n' "$canonical" > "$tmp_auth"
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
}

authorized_key_has_marker() {
  local auth_file="$1" key_type="$2" key_blob="$3" marker="$4"
  [[ -f "$auth_file" ]] || return 1
  awk -v keytype="$key_type" -v keyblob="$key_blob" -v marker="$marker" '
    {
      matchline = 0
      for (i = 1; i <= NF; i++) {
        if ($i == keytype && $(i + 1) == keyblob) {
          matchline = 1
          break
        }
      }
      if (matchline && index($0, marker) > 0) found = 1
    }
    END {
      exit found ? 0 : 1
    }
  ' "$auth_file"
}

install_ssh_key() {
  local auth_dir="$DEPLOYER_HOME/.ssh"
  local auth_file="$auth_dir/authorized_keys"
  local deploy_type="" deploy_blob="" admin_type="" admin_blob=""
  install -d -m 700 -o "$DEPLOYER_USER" -g "$DEPLOYER_GROUP" "$auth_dir"

  if [[ -n "$SSH_PUBLIC_KEY" ]]; then
    normalize_ssh_public_key "$SSH_PUBLIC_KEY" "deploy"
    read -r deploy_type deploy_blob _ <<< "$NORMALIZED_KEY"
  fi
  if [[ -n "$ADMIN_SSH_PUBLIC_KEY" ]]; then
    normalize_ssh_public_key "$ADMIN_SSH_PUBLIC_KEY" "admin"
    read -r admin_type admin_blob _ <<< "$NORMALIZED_KEY"
  fi

  if [[ -n "$deploy_type" && -n "$admin_type" &&
    "$deploy_type $deploy_blob" == "$admin_type $admin_blob" ]]; then
    die "deploy and admin SSH public keys must be different; use separate keys for deploy/redeploy and admin commands"
  fi
  if [[ -n "$deploy_type" ]] &&
    authorized_key_has_marker "$auth_file" "$deploy_type" "$deploy_blob" "deployer-admin"; then
    die "deploy and admin SSH public keys must be different; use separate keys for deploy/redeploy and admin commands"
  fi
  if [[ -n "$admin_type" ]] &&
    authorized_key_has_marker "$auth_file" "$admin_type" "$admin_blob" "deployer-apply"; then
    die "deploy and admin SSH public keys must be different; use separate keys for deploy/redeploy and admin commands"
  fi

  if [[ -z "$deploy_type" && -z "$admin_type" ]]; then
    if [[ -s "$auth_file" ]]; then
      chown "$DEPLOYER_USER:$DEPLOYER_GROUP" "$auth_file"
      chmod 600 "$auth_file"
      log "Preserving existing authorized_keys for $DEPLOYER_USER"
    else
      warn "No SSH public key supplied (--ssh-key or --admin-ssh-key) and $auth_file is empty; SSH deploy and admin transports are not configured yet."
    fi
    return
  fi

  if [[ -n "$deploy_type" ]]; then
    upsert_authorized_key "$auth_dir" "$auth_file" "$deploy_type" "$deploy_blob" \
      "restrict,command=\"$FORCED_COMMAND\" $deploy_type $deploy_blob deployer"
    log "Authorized deploy key for $DEPLOYER_USER (deploy/redeploy only; forced command $FORCED_COMMAND)"
  fi

  if [[ -n "$admin_type" ]]; then
    upsert_authorized_key "$auth_dir" "$auth_file" "$admin_type" "$admin_blob" \
      "restrict,command=\"$ADMIN_FORCED_COMMAND\" $admin_type $admin_blob deployer-admin"
    log "Authorized admin key for $DEPLOYER_USER (forced command $ADMIN_FORCED_COMMAND)"
  else
    log "No admin SSH key supplied (--admin-ssh-key or DEPLOYER_ADMIN_SSH_PUBLIC_KEY); preserving existing admin entries"
  fi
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
    -v "$TOKEN_FILE:$TOKEN_FILE:ro" \
    -v "$DATA_DIR:$DATA_DIR" \
    "$CONTROLLER_IMAGE" >/dev/null

  attach_controller_to_network

  local ready=0 state
  for ((i = 0; i < 60; i++)); do
    if curl -fsS --max-time 5 http://127.0.0.1:8787/status >/dev/null 2>&1; then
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
  load_existing_env_identity
  validate_config
  ensure_docker
  ensure_swarm
  ensure_deployer_network
  ensure_paths
  ensure_user
  ensure_host_tools
  write_token
  install_sudoers_rule
  install_ssh_key
  start_controller
  log "Bootstrap complete"
  log "  controller container: $CONTAINER_NAME ($CONTROLLER_IMAGE)"
  log "  deployer-api network: $DEPLOYER_API_NETWORK (attachable)"
  log "  runner image:         $RUNNER_IMAGE"
  log "  data dir:             $DATA_DIR"
  log "  token file:           $TOKEN_FILE (0600, owner $DEPLOYER_USER; mounted read-only in controller)"
  log "  ssh user:             $DEPLOYER_USER (deploy command: $FORCED_COMMAND)"
  log "  admin SSH command:    $ADMIN_FORCED_COMMAND"
  log "  sudoers rules:        $SUDOERS_FILE (restricted to container deployer-apply and deployer-admin)"
  log "  container CLIs:       docker exec $CONTAINER_NAME deployer-apply|deployer-admin|deployer-secrets|deployer-state"
  log "Next: configure DNS and GitHub Actions secrets, then push a deploy package."
}

main "$@"
