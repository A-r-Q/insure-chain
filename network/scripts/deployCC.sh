#!/usr/bin/env bash
# InsureChain Chaincode Deployment Script (claims-cc, 4 Physical Orgs + 5 PDCs + 2-of-4 Endorsement)
# Usage: ./deployCC.sh [-v 1.0] [-s 1]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

FABRIC_SAMPLES_DIR="${FABRIC_SAMPLES_DIR:-/data/${USER}/my_home/fabric-samples}"
RUNTIME_DIR="${RUNTIME_DIR:-/data/${USER}/my_home/insure-chain-runtime}"
CHANNEL_NAME="${CHANNEL_NAME:-claims-channel}"
CC_NAME="claims-cc"
CC_VERSION="1.0"
CC_SEQUENCE="1"
ENDORSEMENT_POLICY="OutOf(2, 'HospitalMSP.peer', 'InsurerAMSP.peer', 'InsurerBMSP.peer', 'RegulatorMSP.peer')"

while getopts "v:s:" opt; do
  case "${opt}" in
    v) CC_VERSION="${OPTARG}" ;;
    s) CC_SEQUENCE="${OPTARG}" ;;
    *) echo "Usage: $0 [-v version] [-s sequence]" >&2; exit 1 ;;
  esac
done

log_info() { echo -e "\033[1;34m[DeployCC]\033[0m $*"; }
log_ok()   { echo -e "\033[1;32m[DeployCC OK]\033[0m $*"; }
log_err()  { echo -e "\033[1;31m[DeployCC ERR]\033[0m $*" >&2; }

# Sync latest chaincode (excluding node_modules/test) and collections_config to WSL runtime
log_info "Syncing chaincode and collections_config.json to ${RUNTIME_DIR}..."
mkdir -p "${RUNTIME_DIR}/chaincode" "${RUNTIME_DIR}/packages"
rsync -a --delete \
  --exclude 'node_modules/' \
  --exclude 'test/' \
  --exclude 'coverage/' \
  "${SOURCE_ROOT}/chaincode/" "${RUNTIME_DIR}/chaincode/"

cp -f "${SOURCE_ROOT}/network/collections_config.json" "${RUNTIME_DIR}/network/collections_config.json"
cp -f "${SOURCE_ROOT}/network/scripts/envVar.sh" "${RUNTIME_DIR}/network/scripts/envVar.sh"

# shellcheck source=envVar.sh
source "${RUNTIME_DIR}/network/scripts/envVar.sh"

COLLECTIONS_CONFIG="${RUNTIME_DIR}/network/collections_config.json"
CC_LABEL="${CC_NAME}_${CC_VERSION}"
CC_PKG="${RUNTIME_DIR}/packages/${CC_LABEL}.tar.gz"

# Wait briefly if containers just auto-restarted on WSL wake
for port in 7050 7051 8051 9051 10051; do
  for _ in $(seq 1 20); do
    if (echo >/dev/tcp/127.0.0.1/"${port}") >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
done

log_info "Packaging Node.js chaincode '${CC_LABEL}'..."
rm -f "${CC_PKG}"
setGlobals hospital
peer lifecycle chaincode package "${CC_PKG}" \
  --path "${RUNTIME_DIR}/chaincode" \
  --lang node \
  --label "${CC_LABEL}"

for org in hospital insurera insurerb regulator; do
  setGlobals "${org}"
  log_info "Installing '${CC_LABEL}' on ${CORE_PEER_LOCALMSPID} (${CORE_PEER_ADDRESS})..."
  if peer lifecycle chaincode queryinstalled 2>/dev/null | grep -q "Label: ${CC_LABEL}"; then
    log_info "Package '${CC_LABEL}' already installed on ${CORE_PEER_LOCALMSPID}, skipping install."
  else
    peer lifecycle chaincode install "${CC_PKG}"
  fi
done

setGlobals hospital
PACKAGE_ID="$(peer lifecycle chaincode queryinstalled --output json | jq -r ".installed_chaincodes[] | select(.label==\"${CC_LABEL}\") | .package_id" | head -n 1)"
if [ -z "${PACKAGE_ID}" ]; then
  log_err "Failed to extract PACKAGE_ID for label '${CC_LABEL}'"
  exit 1
fi
log_info "Resolved PACKAGE_ID=${PACKAGE_ID}"

for org in hospital insurera insurerb regulator; do
  setGlobals "${org}"
  ALREADY_APPROVED="$(peer lifecycle chaincode checkcommitreadiness \
    --channelID "${CHANNEL_NAME}" \
    --name "${CC_NAME}" \
    --version "${CC_VERSION}" \
    --sequence "${CC_SEQUENCE}" \
    --collections-config "${COLLECTIONS_CONFIG}" \
    --signature-policy "${ENDORSEMENT_POLICY}" \
    --output json 2>/dev/null | jq -r ".approvals[\"${CORE_PEER_LOCALMSPID}\"] // false" || echo "false")"
  if [ "${ALREADY_APPROVED}" = "true" ]; then
    log_info "${CORE_PEER_LOCALMSPID} already approved '${CC_NAME}' v${CC_VERSION} (seq ${CC_SEQUENCE}), skipping."
    continue
  fi
  log_info "Approving '${CC_NAME}' v${CC_VERSION} (seq ${CC_SEQUENCE}) for ${CORE_PEER_LOCALMSPID}..."
  peer lifecycle chaincode approveformyorg \
    -o localhost:7050 \
    --ordererTLSHostnameOverride orderer.insurechain.com \
    --tls \
    --cafile "${ORDERER_CA}" \
    --channelID "${CHANNEL_NAME}" \
    --name "${CC_NAME}" \
    --version "${CC_VERSION}" \
    --package-id "${PACKAGE_ID}" \
    --sequence "${CC_SEQUENCE}" \
    --collections-config "${COLLECTIONS_CONFIG}" \
    --signature-policy "${ENDORSEMENT_POLICY}"
done

log_info "Checking commit readiness across all 4 organizations..."
setGlobals hospital
peer lifecycle chaincode checkcommitreadiness \
  --channelID "${CHANNEL_NAME}" \
  --name "${CC_NAME}" \
  --version "${CC_VERSION}" \
  --sequence "${CC_SEQUENCE}" \
  --collections-config "${COLLECTIONS_CONFIG}" \
  --signature-policy "${ENDORSEMENT_POLICY}" \
  --output json

log_info "Committing '${CC_NAME}' v${CC_VERSION} to '${CHANNEL_NAME}'..."
parsePeerConnectionParameters hospital insurera insurerb regulator
setGlobals hospital
peer lifecycle chaincode commit \
  -o localhost:7050 \
  --ordererTLSHostnameOverride orderer.insurechain.com \
  --tls \
  --cafile "${ORDERER_CA}" \
  --channelID "${CHANNEL_NAME}" \
  --name "${CC_NAME}" \
  --version "${CC_VERSION}" \
  --sequence "${CC_SEQUENCE}" \
  --collections-config "${COLLECTIONS_CONFIG}" \
  --signature-policy "${ENDORSEMENT_POLICY}" \
  "${PEER_CONN_PARMS[@]}"

log_info "Verifying committed chaincode definition..."
peer lifecycle chaincode querycommitted \
  --channelID "${CHANNEL_NAME}" \
  --name "${CC_NAME}" \
  --output json | jq .

log_ok "Chaincode '${CC_NAME}' v${CC_VERSION} (seq ${CC_SEQUENCE}) deployed with 5 PDCs and 2-of-4 endorsement policy!"
