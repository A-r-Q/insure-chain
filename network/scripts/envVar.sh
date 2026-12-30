#!/usr/bin/env bash
# InsureChain Fabric 2.5 Environment Variables Helper
# Supports 4 Physical Orgs: hospital (1), insurera (2), insurerb (3), regulator (4)

FABRIC_SAMPLES_DIR="${FABRIC_SAMPLES_DIR:-/data/${USER}/my_home/fabric-samples}"
RUNTIME_DIR="${RUNTIME_DIR:-/data/${USER}/my_home/insure-chain-runtime}"
CHANNEL_NAME="${CHANNEL_NAME:-claims-channel}"

export PATH="${FABRIC_SAMPLES_DIR}/bin:${PATH}"
export CORE_PEER_TLS_ENABLED=true

# Use runtime peercfg when available, fallback to fabric-samples/config
if [ -d "${RUNTIME_DIR}/network/peercfg" ]; then
  export FABRIC_CFG_PATH="${RUNTIME_DIR}/network/peercfg"
else
  export FABRIC_CFG_PATH="${FABRIC_SAMPLES_DIR}/config"
fi

ORGS_DIR="${RUNTIME_DIR}/network/organizations"

export ORDERER_CA="${ORGS_DIR}/ordererOrganizations/insurechain.com/tlsca/tlsca.insurechain.com-cert.pem"
export ORDERER_ADMIN_TLS_SIGN_CERT="${ORGS_DIR}/ordererOrganizations/insurechain.com/orderers/orderer.insurechain.com/tls/server.crt"
export ORDERER_ADMIN_TLS_PRIVATE_KEY="${ORGS_DIR}/ordererOrganizations/insurechain.com/orderers/orderer.insurechain.com/tls/server.key"

export PEER0_HOSPITAL_CA="${ORGS_DIR}/peerOrganizations/hospital.insurechain.com/tlsca/tlsca.hospital.insurechain.com-cert.pem"
export PEER0_INSURERA_CA="${ORGS_DIR}/peerOrganizations/insurera.insurechain.com/tlsca/tlsca.insurera.insurechain.com-cert.pem"
export PEER0_INSURERB_CA="${ORGS_DIR}/peerOrganizations/insurerb.insurechain.com/tlsca/tlsca.insurerb.insurechain.com-cert.pem"
export PEER0_REGULATOR_CA="${ORGS_DIR}/peerOrganizations/regulator.insurechain.com/tlsca/tlsca.regulator.insurechain.com-cert.pem"

setGlobals() {
  local USING_ORG="$1"
  unset CORE_PEER_TLS_SERVERHOSTOVERRIDE
  case "${USING_ORG}" in
    1|hospital|Hospital|HospitalMSP)
      export CORE_PEER_LOCALMSPID="HospitalMSP"
      export CORE_PEER_TLS_ROOTCERT_FILE="${PEER0_HOSPITAL_CA}"
      export CORE_PEER_MSPCONFIGPATH="${ORGS_DIR}/peerOrganizations/hospital.insurechain.com/users/Admin@hospital.insurechain.com/msp"
      export CORE_PEER_ADDRESS="localhost:7051"
      ;;
    2|insurera|InsurerA|InsurerAMSP)
      export CORE_PEER_LOCALMSPID="InsurerAMSP"
      export CORE_PEER_TLS_ROOTCERT_FILE="${PEER0_INSURERA_CA}"
      export CORE_PEER_MSPCONFIGPATH="${ORGS_DIR}/peerOrganizations/insurera.insurechain.com/users/Admin@insurera.insurechain.com/msp"
      export CORE_PEER_ADDRESS="localhost:8051"
      ;;
    3|insurerb|InsurerB|InsurerBMSP)
      export CORE_PEER_LOCALMSPID="InsurerBMSP"
      export CORE_PEER_TLS_ROOTCERT_FILE="${PEER0_INSURERB_CA}"
      export CORE_PEER_MSPCONFIGPATH="${ORGS_DIR}/peerOrganizations/insurerb.insurechain.com/users/Admin@insurerb.insurechain.com/msp"
      export CORE_PEER_ADDRESS="localhost:9051"
      ;;
    4|regulator|Regulator|RegulatorMSP)
      export CORE_PEER_LOCALMSPID="RegulatorMSP"
      export CORE_PEER_TLS_ROOTCERT_FILE="${PEER0_REGULATOR_CA}"
      export CORE_PEER_MSPCONFIGPATH="${ORGS_DIR}/peerOrganizations/regulator.insurechain.com/users/Admin@regulator.insurechain.com/msp"
      export CORE_PEER_ADDRESS="localhost:10051"
      ;;
    *)
      echo "ERROR: Unknown organization '${USING_ORG}'. Expected: hospital|insurera|insurerb|regulator (or 1..4)" >&2
      return 1
      ;;
  esac
}

parsePeerConnectionParameters() {
  PEER_CONN_PARMS=()
  PEERS=""
  while [ "$#" -gt 0 ]; do
    setGlobals "$1"
    local PEER_ADDR="${CORE_PEER_ADDRESS}"
    local CA_FILE="${CORE_PEER_TLS_ROOTCERT_FILE}"
    PEERS="${PEERS} ${CORE_PEER_LOCALMSPID}"
    PEER_CONN_PARMS+=(--peerAddresses "${PEER_ADDR}" --tlsRootCertFiles "${CA_FILE}")
    shift
  done
}
