#!/usr/bin/env bash
# InsureChain End-to-End Fabric CLI Smoke Test (P2 Verification)
# Verifies: 2-of-4 endorsement, on-chain ECDSA verify, anti-replay nonce, authentic Peer PDC denial,
# indemnity balance deduction, duplicate policy block, controlled fraud rejection + PDC forensic trail,
# supplemental claim exhaustion, history audit, and tri-party PDC hash verification.

set -euo pipefail

RUNTIME_DIR="${RUNTIME_DIR:-/data/${USER}/my_home/insure-chain-runtime}"
CHANNEL_NAME="${CHANNEL_NAME:-claims-channel}"
CC_NAME="claims-cc"

# shellcheck source=envVar.sh
source "${RUNTIME_DIR}/network/scripts/envVar.sh"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

log_step() { echo -e "\n\033[1;36m=== $* ===\033[0m"; }
log_ok()   { echo -e "\033[1;32m[PASS]\033[0m $*"; }
log_fail() { echo -e "\033[1;31m[FAIL]\033[0m $*" >&2; exit 1; }

# Generate real ECDSA P-256 keypair for test patient and an impostor
openssl ecparam -name prime256v1 -genkey -noout -out "${TMP_DIR}/pat_priv.pem" 2>/dev/null
openssl pkey -in "${TMP_DIR}/pat_priv.pem" -pubout -out "${TMP_DIR}/pat_pub.pem" 2>/dev/null
openssl ecparam -name prime256v1 -genkey -noout -out "${TMP_DIR}/imp_priv.pem" 2>/dev/null

PAT_PUB_PEM="$(cat "${TMP_DIR}/pat_pub.pem")"
PAT_ID_HASH="$(printf '%s' '110101199001011234:SMOKE_SALT' | sha256sum | awk '{print $1}')"
POL_A_HASH="$(printf '%s' 'InsurerAMSP:POL-A-SMOKE-01:SMOKE_SALT' | sha256sum | awk '{print $1}')"
POL_B_HASH="$(printf '%s' 'InsurerBMSP:POL-B-SMOKE-01:SMOKE_SALT' | sha256sum | awk '{print $1}')"

INV_ID="INV-SMOKE-$(date +%s)"
NOW_TS="$(date +%s)"
EXPIRES_AT="$((NOW_TS + 86400))"

sign_auth_payload() {
  local priv_key="$1"
  local action="$2"
  local expires="$3"
  local inv_id="$4"
  local nonce="$5"
  local target_msp="$6"

  python3 -c '
import json, sys
obj = {
  "action": sys.argv[1],
  "expiresAt": int(sys.argv[2]),
  "invoiceId": sys.argv[3],
  "nonce": int(sys.argv[4]),
  "targetInsurerMsp": sys.argv[5],
}
sys.stdout.write(json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False))
' "${action}" "${expires}" "${inv_id}" "${nonce}" "${target_msp}" \
  | openssl dgst -sha256 -sign "${priv_key}" | base64 -w 0
}

make_json_args() {
  python3 -c 'import json, sys; print(json.dumps({"Args": sys.argv[1:]}, ensure_ascii=False))' "$@"
}

MED_JSON="$(python3 -c '
import json, sys
obj = {
  "invoiceId": sys.argv[1],
  "patientNameMasked": "张*",
  "hospitalName": "协和示范医院",
  "department": "普外科",
  "diagnosisCode": "K35.8",
  "diagnosisName": "急性阑尾炎",
  "admitDate": "2026-12-05",
  "dischargeDate": "2026-12-10",
  "items": [
    {"name": "腹腔镜阑尾切除术", "category": "手术费", "amount": 1200000},
    {"name": "住院及药品费", "category": "综合费", "amount": 800000}
  ],
  "attendingDoctor": "李医生",
  "detailSalt": "a1b2c3d4e5f60718293a4b5c6d7e8f90"
}
print(json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False))
' "${INV_ID}")"
MED_B64="$(printf '%s' "${MED_JSON}" | base64 -w 0)"

make_claim_transient_b64() {
  python3 -c '
import json, sys
obj = {
  "claimId": sys.argv[1],
  "invoiceId": sys.argv[2],
  "policyNo": sys.argv[3],
  "productName": "商业医疗险2026",
  "deductibleApplied": 0,
  "payoutRatio": 100,
  "calculatedAmount": int(sys.argv[4]),
  "adjusterId": "ADJ-SMOKE",
  "internalRemark": "CLI smoke test",
  "detailSalt": "f0e1d2c3b4a5968778695a4b3c2d1e0f"
}
print(json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False))
' "$1" "$2" "$3" "$4" | base64 -w 0
}

invoke_cc() {
  local caller_org="$1"
  local endorser1="$2"
  local endorser2="$3"
  local args_json="$4"
  local transient_json="${5:-}"

  parsePeerConnectionParameters "${endorser1}" "${endorser2}"
  setGlobals "${caller_org}"

  if [ -n "${transient_json}" ]; then
    peer chaincode invoke \
      -o localhost:7050 \
      --ordererTLSHostnameOverride orderer.insurechain.com \
      --tls --cafile "${ORDERER_CA}" \
      -C "${CHANNEL_NAME}" -n "${CC_NAME}" \
      "${PEER_CONN_PARMS[@]}" \
      --transient "${transient_json}" \
      --waitForEvent \
      -c "${args_json}"
  else
    peer chaincode invoke \
      -o localhost:7050 \
      --ordererTLSHostnameOverride orderer.insurechain.com \
      --tls --cafile "${ORDERER_CA}" \
      -C "${CHANNEL_NAME}" -n "${CC_NAME}" \
      "${PEER_CONN_PARMS[@]}" \
      --waitForEvent \
      -c "${args_json}"
  fi
}

query_cc() {
  local caller_org="$1"
  local args_json="$2"
  setGlobals "${caller_org}"
  peer chaincode query -C "${CHANNEL_NAME}" -n "${CC_NAME}" -c "${args_json}"
}

# ---- Step 1: Hospital issues invoice (2-of-4: hospital + regulator) ----
log_step "1. HospitalMSP issues ${INV_ID} (total=2000000, medicare=1000000 => reimbursable=1000000)"
ISSUE_ARGS="$(make_json_args IssueInvoice "${INV_ID}" "HOSP-BJ-001" "${PAT_ID_HASH}" "${PAT_PUB_PEM}" "INPATIENT" "2026-12-10" "2026-12-05" "2026-12-10" "2000000" "1000000")"
invoke_cc hospital hospital regulator "${ISSUE_ARGS}" "{\"medicalDetail\":\"${MED_B64}\"}"
INV_STATE="$(query_cc regulator "$(make_json_args GetInvoice "${INV_ID}")")"
echo "${INV_STATE}" | jq '{invoiceId, status, remainingBalance}'
[ "$(echo "${INV_STATE}" | jq -r '.remainingBalance')" = "1000000" ] || log_fail "Unexpected remainingBalance"
log_ok "Invoice issued with 2-of-4 endorsement and anchored on ledger."

# ---- Step 2: Fake patient signature must be rejected on-chain ----
log_step "2. Impostor signature GrantAuthorization must fail with ERR_INVALID_SIGNATURE"
FAKE_SIG="$(sign_auth_payload "${TMP_DIR}/imp_priv.pem" GRANT "${EXPIRES_AT}" "${INV_ID}" 1 InsurerAMSP)"
FAKE_AUTH_ARGS="$(make_json_args GrantAuthorization "${INV_ID}" "InsurerAMSP" "${EXPIRES_AT}" "1" "${FAKE_SIG}")"
set +e
FAKE_OUT="$(invoke_cc hospital hospital insurera "${FAKE_AUTH_ARGS}" "{\"medicalDetail\":\"${MED_B64}\"}" 2>&1)"
FAKE_RC=$?
set -e
[ "${FAKE_RC}" -ne 0 ] && echo "${FAKE_OUT}" | grep -q "ERR_INVALID_SIGNATURE" || log_fail "Expected ERR_INVALID_SIGNATURE, got: ${FAKE_OUT}"
log_ok "On-chain ECDSA verification rejected forged patient signature."

# ---- Step 3: Genuine patient signature authorizes InsurerA; replay nonce=1 must fail ----
log_step "3. Genuine patient signature authorizes InsurerAMSP (nonce=1) + Anti-replay check"
SIG_A1="$(sign_auth_payload "${TMP_DIR}/pat_priv.pem" GRANT "${EXPIRES_AT}" "${INV_ID}" 1 InsurerAMSP)"
AUTH_A_ARGS="$(make_json_args GrantAuthorization "${INV_ID}" "InsurerAMSP" "${EXPIRES_AT}" "1" "${SIG_A1}")"
invoke_cc hospital hospital insurera "${AUTH_A_ARGS}" "{\"medicalDetail\":\"${MED_B64}\"}"
sleep 1

set +e
REPLAY_OUT="$(invoke_cc hospital hospital insurera "${AUTH_A_ARGS}" "{\"medicalDetail\":\"${MED_B64}\"}" 2>&1)"
REPLAY_RC=$?
set -e
[ "${REPLAY_RC}" -ne 0 ] && echo "${REPLAY_OUT}" | grep -q "ERR_NONCE_REPLAY" || log_fail "Expected ERR_NONCE_REPLAY, got: ${REPLAY_OUT}"
log_ok "InsurerAMSP authorized and stale nonce replay blocked."

# ---- Step 4: Authentic PDC Privacy Isolation (InsurerA reads OK; InsurerB DENIED by Peer!) ----
log_step "4. PDC Isolation Proof: InsurerA reads pdc_hosp_insA; InsurerB MUST be denied by Fabric Peer"
READ_A="$(query_cc insurera "$(make_json_args GetMedicalDetailPrivate "${INV_ID}" "pdc_hosp_insA")")"
echo "${READ_A}" | jq '{invoiceId, diagnosisName, hospitalName}'
[ "$(echo "${READ_A}" | jq -r '.diagnosisName')" = "急性阑尾炎" ] || log_fail "InsurerA failed to read diagnosisName"

set +e
PROBE_B_OUT="$(query_cc insurerb "$(make_json_args GetMedicalDetailPrivate "${INV_ID}" "pdc_hosp_insA")" 2>&1)"
PROBE_B_RC=$?
set -e
echo "InsurerB probe response: ${PROBE_B_OUT}"
[ "${PROBE_B_RC}" -ne 0 ] || log_fail "SECURITY FAILURE: InsurerB should NOT be able to read pdc_hosp_insA!"
log_ok "Authentic Fabric Peer memberOnlyRead denied competitor InsurerB access to pdc_hosp_insA."

# ---- Step 5: InsurerA first claim 600,000 + duplicate policy check ----
log_step "5. InsurerAMSP claims 600000 (remaining -> 400000) + same policy duplicate blocked"
CLM_A1="CLM-A1-${NOW_TS}"
CLM_A1_B64="$(make_claim_transient_b64 "${CLM_A1}" "${INV_ID}" "POL-A-SMOKE-01" 600000)"
invoke_cc insurera insurera regulator "$(make_json_args SubmitClaim "${CLM_A1}" "${INV_ID}" "${POL_A_HASH}" "600000")" "{\"claimPrivateDetail\":\"${CLM_A1_B64}\"}"

INV_AFTER_A="$(query_cc regulator "$(make_json_args GetInvoice "${INV_ID}")")"
echo "${INV_AFTER_A}" | jq '{invoiceId, status, claimedTotal, remainingBalance}'
[ "$(echo "${INV_AFTER_A}" | jq -r '.remainingBalance')" = "400000" ] || log_fail "Expected remainingBalance=400000"

CLM_A_DUP="CLM-ADUP-${NOW_TS}"
CLM_ADUP_B64="$(make_claim_transient_b64 "${CLM_A_DUP}" "${INV_ID}" "POL-A-SMOKE-01" 100000)"
invoke_cc insurera insurera regulator "$(make_json_args SubmitClaim "${CLM_A_DUP}" "${INV_ID}" "${POL_A_HASH}" "100000")" "{\"claimPrivateDetail\":\"${CLM_ADUP_B64}\"}"
DUP_REASON="$(query_cc regulator "$(make_json_args ListClaimsByInvoice "${INV_ID}")" | jq -r ".[] | select(.claimId==\"${CLM_A_DUP}\") | .reasonCode")"
[ "${DUP_REASON}" = "DUPLICATE_POLICY_CLAIM" ] || log_fail "Expected DUPLICATE_POLICY_CLAIM, got ${DUP_REASON}"
log_ok "First claim settled atomically; same-policy duplicate claim blocked."

# ---- Step 6: Patient authorizes InsurerB; InsurerB over-claim 1,000,000 -> REJECTED_FRAUD + Alert + PDC forensic ----
log_step "6. InsurerBMSP over-claim 1000000 (> 400000) -> Controlled Rejection + FraudAlert + PDC audit trail"
SIG_B1="$(sign_auth_payload "${TMP_DIR}/pat_priv.pem" GRANT "${EXPIRES_AT}" "${INV_ID}" 1 InsurerBMSP)"
invoke_cc hospital hospital insurerb "$(make_json_args GrantAuthorization "${INV_ID}" "InsurerBMSP" "${EXPIRES_AT}" "1" "${SIG_B1}")" "{\"medicalDetail\":\"${MED_B64}\"}"
sleep 1

CLM_B_FRAUD="CLM-BFRAUD-${NOW_TS}"
CLM_BF_B64="$(make_claim_transient_b64 "${CLM_B_FRAUD}" "${INV_ID}" "POL-B-SMOKE-01" 1000000)"
invoke_cc insurerb insurerb regulator "$(make_json_args SubmitClaim "${CLM_B_FRAUD}" "${INV_ID}" "${POL_B_HASH}" "1000000")" "{\"claimPrivateDetail\":\"${CLM_BF_B64}\"}"

INV_AFTER_FRAUD="$(query_cc regulator "$(make_json_args GetInvoice "${INV_ID}")")"
[ "$(echo "${INV_AFTER_FRAUD}" | jq -r '.remainingBalance')" = "400000" ] || log_fail "Balance must stay 400000 after fraud block"
ALERTS="$(query_cc regulator "$(make_json_args ListFraudAlerts)")"
echo "${ALERTS}" | jq "[.[] | select(.invoiceId==\"${INV_ID}\") | {alertId, alertType, severity, triggerInsurerMsp}]"
echo "${ALERTS}" | grep -q "OVER_CLAIM_ATTEMPT" || log_fail "Expected OVER_CLAIM_ATTEMPT alert"

REG_PDC_FRAUD="$(query_cc regulator "$(make_json_args GetClaimPrivateDetail "${CLM_B_FRAUD}" "pdc_insB_reg")")"
[ "$(echo "${REG_PDC_FRAUD}" | jq -r '.policyNo')" = "POL-B-SMOKE-01" ] || log_fail "Regulator could not audit rejected fraud claim PDC"
log_ok "Over-claim intercepted cleanly; balance protected; FraudAlert & pdc_insB_reg forensic evidence recorded."

# ---- Step 7: InsurerB legitimate supplemental claim 400,000 -> EXHAUSTED ----
log_step "7. InsurerBMSP legal supplemental claim 400000 -> remaining=0, status=EXHAUSTED"
CLM_B_OK="CLM-BOK-${NOW_TS}"
CLM_BOK_B64="$(make_claim_transient_b64 "${CLM_B_OK}" "${INV_ID}" "POL-B-SMOKE-01" 400000)"
invoke_cc insurerb insurerb regulator "$(make_json_args SubmitClaim "${CLM_B_OK}" "${INV_ID}" "${POL_B_HASH}" "400000")" "{\"claimPrivateDetail\":\"${CLM_BOK_B64}\"}"

INV_FINAL="$(query_cc regulator "$(make_json_args GetInvoice "${INV_ID}")")"
echo "${INV_FINAL}" | jq '{invoiceId, status, claimedTotal, remainingBalance}'
[ "$(echo "${INV_FINAL}" | jq -r '.status')" = "EXHAUSTED" ] || log_fail "Expected EXHAUSTED"
[ "$(echo "${INV_FINAL}" | jq -r '.remainingBalance')" = "0" ] || log_fail "Expected remainingBalance=0"
log_ok "Supplemental claim approved and invoice exhausted."

# ---- Step 8: Regulator full history & tri-party PDC hash verification ----
log_step "8. Regulator GetInvoiceHistory & Tri-Party PDC Hash Verification"
HIST="$(query_cc regulator "$(make_json_args GetInvoiceHistory "${INV_ID}")")"
HIST_COUNT="$(echo "${HIST}" | jq 'length')"
echo "History snapshots count: ${HIST_COUNT}"
[ "${HIST_COUNT}" -eq 3 ] || log_fail "Expected 3 history states, got ${HIST_COUNT}"

for pdc in pdc_hosp_only pdc_hosp_insA pdc_hosp_insB; do
  VRES="$(query_cc regulator "$(make_json_args VerifyPrivateDataHash MEDICAL_DETAIL "${INV_ID}" "${pdc}")")"
  echo "${VRES}" | jq '{collectionName, matched, onChainPdcHashHex}'
  [ "$(echo "${VRES}" | jq -r '.matched')" = "true" ] || log_fail "Hash mismatch for ${pdc}"
done

log_ok "ALL 8 END-TO-END FABRIC CLI SMOKE CHECKS PASSED!"
