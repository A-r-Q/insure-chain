#!/usr/bin/env bash
# InsureChain 4-Organization Fabric 2.5 Network Lifecycle Manager
# Usage: ./network.sh up | down | restart | status

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

FABRIC_SAMPLES_DIR="${FABRIC_SAMPLES_DIR:-/data/${USER}/my_home/fabric-samples}"
RUNTIME_DIR="${RUNTIME_DIR:-/data/${USER}/my_home/insure-chain-runtime}"
COMPOSE_PROJECT="insurechain"
COMPOSE_FILE="${RUNTIME_DIR}/network/docker/docker-compose-insurechain.yaml"
CHANNEL_NAME="${CHANNEL_NAME:-claims-channel}"

log_info() { echo -e "\033[1;34m[InsureChain]\033[0m $*"; }
log_ok()   { echo -e "\033[1;32m[InsureChain OK]\033[0m $*"; }
log_err()  { echo -e "\033[1;31m[InsureChain ERR]\033[0m $*" >&2; }

check_prereqs() {
  for bin in cryptogen configtxgen osnadmin peer; do
    if [ ! -x "${FABRIC_SAMPLES_DIR}/bin/${bin}" ]; then
      log_err "Missing Fabric binary: ${FABRIC_SAMPLES_DIR}/bin/${bin}"
      exit 1
    fi
  done
  if ! command -v docker >/dev/null 2>&1; then
    log_err "docker not found in PATH"
    exit 1
  fi
}

sync_to_runtime() {
  log_info "Syncing network configs to WSL ext4 runtime: ${RUNTIME_DIR}/network"
  mkdir -p "${RUNTIME_DIR}/network"
  rsync -a --delete \
    --exclude 'organizations/' \
    --exclude 'channel-artifacts/' \
    --exclude 'peercfg/' \
    "${SOURCE_ROOT}/network/" "${RUNTIME_DIR}/network/"

  # Copy Fabric 2.5 peercfg from local fabric-samples (read-only reference)
  mkdir -p "${RUNTIME_DIR}/network/peercfg"
  if [ -d "${FABRIC_SAMPLES_DIR}/test-network/compose/docker/peercfg" ]; then
    cp -a "${FABRIC_SAMPLES_DIR}/test-network/compose/docker/peercfg/." "${RUNTIME_DIR}/network/peercfg/"
  else
    cp -a "${FABRIC_SAMPLES_DIR}/config/core.yaml" "${RUNTIME_DIR}/network/peercfg/core.yaml"
  fi
}

wait_for_port() {
  local host="$1"
  local port="$2"
  local retries="${3:-30}"
  for _ in $(seq 1 "${retries}"); do
    if (echo >/dev/tcp/"${host}"/"${port}") >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  log_err "Timeout waiting for ${host}:${port}"
  return 1
}

network_down() {
  log_info "Tearing down InsureChain 4-org Fabric network..."
  if [ -f "${COMPOSE_FILE}" ]; then
    docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" down --volumes --remove-orphans || true
  fi

  # Remove only InsureChain chaincode containers (never touch fabric-samples org1/org2)
  local cc_containers
  cc_containers="$(docker ps -aq --filter 'name=dev-peer0\.(hospital|insurera|insurerb|regulator)\.insurechain\.com' || true)"
  if [ -n "${cc_containers}" ]; then
    log_info "Removing InsureChain chaincode containers..."
    docker rm -f ${cc_containers} || true
  fi

  local cc_images
  cc_images="$(docker images -q --filter 'reference=dev-peer0.*.insurechain.com-*' || true)"
  if [ -n "${cc_images}" ]; then
    log_info "Removing InsureChain chaincode images..."
    docker rmi -f ${cc_images} || true
  fi

  rm -rf "${RUNTIME_DIR}/network/organizations" "${RUNTIME_DIR}/network/channel-artifacts"
  rm -rf "${SOURCE_ROOT}/network/organizations"
  log_ok "InsureChain network cleaned up."
}

network_up() {
  check_prereqs
  network_down
  sync_to_runtime

  export PATH="${FABRIC_SAMPLES_DIR}/bin:${PATH}"

  log_info "Generating X.509 crypto material for Orderer + 4 Orgs..."
  (
    cd "${RUNTIME_DIR}/network"
    cryptogen generate --config=cryptogen/crypto-config.yaml --output=organizations
  )

  log_info "Generating genesis block for channel '${CHANNEL_NAME}'..."
  mkdir -p "${RUNTIME_DIR}/network/channel-artifacts"
  (
    cd "${RUNTIME_DIR}/network/configtx"
    FABRIC_CFG_PATH="${RUNTIME_DIR}/network/configtx" \
      configtxgen -profile ClaimsChannelGenesis \
      -outputBlock "../channel-artifacts/${CHANNEL_NAME}.block" \
      -channelID "${CHANNEL_NAME}"
  )

  log_info "Starting 1 Orderer + 4 Peer Docker containers..."
  docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" up -d

  log_info "Waiting for Orderer (7050/7053) and 4 Peers (7051/8051/9051/10051)..."
  wait_for_port 127.0.0.1 7050 30
  wait_for_port 127.0.0.1 7053 30
  wait_for_port 127.0.0.1 7051 30
  wait_for_port 127.0.0.1 8051 30
  wait_for_port 127.0.0.1 9051 30
  wait_for_port 127.0.0.1 10051 30
  sleep 2

  # shellcheck source=envVar.sh
  source "${RUNTIME_DIR}/network/scripts/envVar.sh"

  log_info "Joining Orderer to channel '${CHANNEL_NAME}' via osnadmin..."
  osnadmin channel join \
    --channelID "${CHANNEL_NAME}" \
    --config-block "${RUNTIME_DIR}/network/channel-artifacts/${CHANNEL_NAME}.block" \
    -o localhost:7053 \
    --ca-file "${ORDERER_CA}" \
    --client-cert "${ORDERER_ADMIN_TLS_SIGN_CERT}" \
    --client-key "${ORDERER_ADMIN_TLS_PRIVATE_KEY}"

  sleep 2

  for org in hospital insurera insurerb regulator; do
    log_info "Joining ${org} peer to '${CHANNEL_NAME}'..."
    setGlobals "${org}"
    local joined=0
    for attempt in 1 2 3 4 5; do
      if peer channel join -b "${RUNTIME_DIR}/network/channel-artifacts/${CHANNEL_NAME}.block"; then
        joined=1
        break
      fi
      log_info "Retry (${attempt}/5) joining ${org} peer..."
      sleep 2
    done
    if [ "${joined}" -ne 1 ]; then
      log_err "Failed to join ${org} peer to channel '${CHANNEL_NAME}'"
      exit 1
    fi
  done

  log_info "Syncing generated organizations/ certificates back to Windows workspace..."
  mkdir -p "${SOURCE_ROOT}/network/organizations"
  rsync -a --delete "${RUNTIME_DIR}/network/organizations/" "${SOURCE_ROOT}/network/organizations/"

  log_ok "InsureChain 4-org Fabric network is UP and channel '${CHANNEL_NAME}' is ready!"
  network_status
}

network_status() {
  echo "=== Docker Containers (insurechain) ==="
  docker ps --filter "label=service=insurechain-fabric" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"

  if [ ! -d "${RUNTIME_DIR}/network/organizations" ]; then
    echo "No active organizations found in ${RUNTIME_DIR}/network/organizations."
    return 0
  fi

  # shellcheck source=envVar.sh
  source "${RUNTIME_DIR}/network/scripts/envVar.sh"

  echo "=== Channel Info across 4 Orgs (${CHANNEL_NAME}) ==="
  for org in hospital insurera insurerb regulator; do
    setGlobals "${org}"
    echo "--- ${CORE_PEER_LOCALMSPID} (${CORE_PEER_ADDRESS}) ---"
    peer channel list
    peer channel getinfo -c "${CHANNEL_NAME}"
  done
}

MODE="${1:-help}"
case "${MODE}" in
  up)
    network_up
    ;;
  down)
    network_down
    ;;
  restart)
    network_up
    ;;
  status)
    network_status
    ;;
  *)
    echo "Usage: $0 {up|down|restart|status}"
    exit 1
    ;;
esac
