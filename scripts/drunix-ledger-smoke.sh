#!/usr/bin/env bash
set -euo pipefail

API_URL="${TRUSTMESH_API_URL:-http://127.0.0.1:4173}"
NETWORK_DIR="${DRUNIX_TEST_NETWORK:-$(pwd)}"
CHANNEL="${DRUNIX_CHANNEL:-mychannel}"
CHAINCODE="${DRUNIX_CHAINCODE:-trustmesh}"
APP_ROOT="${TRUSTMESH_REPO_ROOT:-$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)}"
export TRUSTMESH_REPO_ROOT="$APP_ROOT"
declare -a COMMIT_LATENCIES=()

token_for() {
  node -e 'const {tokenizeEntity}=require(process.env.TRUSTMESH_REPO_ROOT+"/server/identity/tokenizer.cjs");process.stdout.write(tokenizeEntity(process.argv[1]))' "$1"
}

cd "$NETWORK_DIR"
DRUNIX_ROOT="$(cd ../.. && pwd)"
export PATH="$DRUNIX_ROOT/build/bin:$PATH"
export FABRIC_CFG_PATH="$(pwd)/../config"
# DRUNIX's helper reads optional shell variables under nounset mode.
set +u
export OVERRIDE_ORG="${OVERRIDE_ORG:-}"
source scripts/envVar.sh
# DRUNIX's setGlobals and peer helpers also use optional variables such as
# VERBOSE; keep nounset disabled while invoking them.
set -eo pipefail

invoke_and_verify() {
  local label="$1" expected="$2" from="$3" to="$4" amount="$5" signals="$6"
  local request screened verdict txid tvp behavior graph reason sender_hash receiver_hash attestation invoke_json query_json audit_json decision audit verified start_ms end_ms

  request="$(jq -cn --arg from "$from" --arg to "$to" --argjson amount "$amount" --argjson signals "$signals" '$signals + {from:$from,to:$to,amount:$amount}')"
  screened="$(curl --fail --silent --show-error -X POST "$API_URL/api/transactions/analyze" -H 'content-type: application/json' --data "$request")"
  verdict="$(jq -r '.verdict' <<< "$screened")"
  txid="$(jq -r '.id' <<< "$screened")"
  tvp="$(jq -r '.agents.tvp.score' <<< "$screened")"
  behavior="$(jq -r '.agents.behavior.score' <<< "$screened")"
  graph="$(jq -r '.agents.graph.score' <<< "$screened")"
  reason="$(jq -r '.reason' <<< "$screened")"

  if [[ "$verdict" != "$expected" ]]; then
    echo "Unexpected TrustMesh verdict for $label: expected $expected, received $verdict" >&2
    jq . <<< "$screened" >&2
    return 1
  fi

  sender_hash="$(token_for "$from")"
  receiver_hash="$(token_for "$to")"
  attestation="$(jq -cn \
    --arg transactionId "$txid" \
    --arg senderHash "$sender_hash" \
    --arg receiverHash "$receiver_hash" \
    --arg verdict "$verdict" \
    --arg reason "$reason" \
    --arg issuerOrg Org1MSP \
    --argjson amountPaise "$((amount * 100))" \
    --argjson tvp "$tvp" \
    --argjson behavior "$behavior" \
    --argjson graph "$graph" \
    '{transactionId:$transactionId,senderHash:$senderHash,receiverHash:$receiverHash,amountPaise:$amountPaise,verdict:$verdict,tvp:$tvp,behavior:$behavior,graph:$graph,reason:$reason,issuerOrg:$issuerOrg}')"
  invoke_json="$(jq -cn --arg payload "$attestation" '{Args:["TransactionGate:Evaluate",$payload]}')"

  verified="$(jq -r '.ledger.verified // false' <<< "$screened")"
  if [[ "$verified" != "true" ]]; then
    echo "Submitting $label ($txid) to DRUNIX as $verdict"
    start_ms="$(date +%s%3N)"
    setGlobals 1 0
    peer chaincode invoke -o localhost:7050 -C "$CHANNEL" -n "$CHAINCODE" -c "$invoke_json" \
      --tls --cafile "$ORDERER_CA" \
      --peerAddresses localhost:7051 --tlsRootCertFiles "$PEER0_ORG1_CA" \
      --peerAddresses localhost:9051 --tlsRootCertFiles "$PEER0_ORG2_CA"
    end_ms="$(date +%s%3N)"
    COMMIT_LATENCIES+=("$((end_ms-start_ms))")
  else
    echo "TrustMesh already committed $label ($txid); checking the ledger readback"
  fi

  query_json="$(jq -cn --arg id "$txid" '{Args:["TransactionGate:ReadDecision",$id]}')"
  # Use the installed Org1 peer for invoke and query; DRUNIX's second Org1
  # peer is not part of this reduced two-peer endorsement set.
  setGlobals 1 0
  decision=''
  for attempt in $(seq 1 20); do
    decision="$(peer chaincode query -C "$CHANNEL" -n "$CHAINCODE" -c "$query_json" 2>/dev/null || true)"
    [[ -n "$decision" ]] && break
    sleep 1
  done
  if [[ -z "$decision" ]]; then
    echo "Decision $txid was not readable from the DRUNIX peer after 20 seconds" >&2
    return 1
  fi
  jq -e --arg id "$txid" --arg expected "$expected" \
    '.transactionId == $id and .verdict == $expected' <<< "$decision" >/dev/null

  audit_json="$(jq -cn --arg id "$txid" '{Args:["AuditTrail:Read",$id]}')"
  audit=''
  for attempt in $(seq 1 20); do
    audit="$(peer chaincode query -C "$CHANNEL" -n "$CHAINCODE" -c "$audit_json" 2>/dev/null || true)"
    [[ -n "$audit" ]] && break
    sleep 1
  done
  if [[ -z "$audit" ]]; then
    echo "Audit record $txid was not readable from the DRUNIX peer after 20 seconds" >&2
    return 1
  fi
  jq -e --arg id "$txid" --arg expected "$expected" \
    '.transactionId == $id and .verdict == $expected and .actorOrg == "Org1MSP"' <<< "$audit" >/dev/null

  printf '| %s | `%s` | `%s` → `%s` | ₹%s | **%s** | verified in payment state and AuditTrail |\n' \
    "$label" "$txid" "$from" "$to" "$amount" "$verdict" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
  echo "Verified $txid in TransactionGate and AuditTrail: $verdict"
}

echo '## TrustMesh transactions committed to the DRUNIX test ledger' >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
echo '| Scenario | Transaction ID | Transfer | Amount | Verdict | Ledger check |' >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
echo '|---|---|---|---:|---|---|' >> "${GITHUB_STEP_SUMMARY:-/dev/null}"

invoke_and_verify 'familiar-purchase' APPROVE acc_000001 mer_001 750 \
  '{"newDevice":false,"newSim":false,"impossibleTravel":false,"scriptedInput":false}'
invoke_and_verify 'device-and-sim-change' HOLD acc_000001 mer_001 1500 \
  '{"newDevice":true,"newSim":true,"impossibleTravel":false,"scriptedInput":false}'
invoke_and_verify 'mule-ring-transfer' BLOCK mule_01_a mule_01_b 9850 \
  '{"newDevice":true,"newSim":true,"impossibleTravel":true,"scriptedInput":true}'

publish_dispute_resolve() {
  local token attestation_id root_id expires payload invoke_json query_json state start_ms end_ms
  token="$(token_for mule_01_b)"
  attestation_id="smoke-attestation-$(date +%s)"
  root_id="smoke-root-${attestation_id}"
  expires="$(date -u -d '+7 days' '+%Y-%m-%dT%H:%M:%SZ')"
  payload="$(jq -cn --arg token "$token" --arg id "$attestation_id" --arg root "$root_id" --arg expiry "$expires" \
    '{entityToken:$token,attestationId:$id,rootEventId:$root,hopIndex:1,taintedAmountPaise:25000,taintRatioBps:5000,muleRole:"COLLECTOR",originBank:"Org1MSP",reportingBank:"Org1MSP",rail:"IMPS",confidenceBps:9200,expiresAt:$expiry,status:"ACTIVE"}')"
  invoke_json="$(jq -cn --arg payload "$payload" '{Args:["RiskAttestation:PublishAttestation",$payload]}')"
  setGlobals 1 0
  peer chaincode invoke -o localhost:7050 -C "$CHANNEL" -n "$CHAINCODE" -c "$invoke_json" --tls --cafile "$ORDERER_CA" --peerAddresses localhost:7051 --tlsRootCertFiles "$PEER0_ORG1_CA" --peerAddresses localhost:9051 --tlsRootCertFiles "$PEER0_ORG2_CA"
  query_json="$(jq -cn --arg id "$attestation_id" '{Args:["RiskAttestation:GetAttestation",$id]}')"
  state="$(peer chaincode query -C "$CHANNEL" -n "$CHAINCODE" -c "$query_json")"
  jq -e '.status == "ACTIVE"' <<< "$state" >/dev/null
  invoke_json="$(jq -cn --arg id "$attestation_id" '{Args:["RiskAttestation:DisputeAttestation",$id,"smoke dispute"]}')"
  peer chaincode invoke -o localhost:7050 -C "$CHANNEL" -n "$CHAINCODE" -c "$invoke_json" --tls --cafile "$ORDERER_CA" --peerAddresses localhost:7051 --tlsRootCertFiles "$PEER0_ORG1_CA" --peerAddresses localhost:9051 --tlsRootCertFiles "$PEER0_ORG2_CA"
  state="$(peer chaincode query -C "$CHANNEL" -n "$CHAINCODE" -c "$query_json")"
  jq -e '.status == "DISPUTED"' <<< "$state" >/dev/null
  invoke_json="$(jq -cn --arg root "$root_id" '{Args:["RiskAttestation:ResolveAttestation",$root,"CLEARED","smoke clear"]}')"
  peer chaincode invoke -o localhost:7050 -C "$CHANNEL" -n "$CHAINCODE" -c "$invoke_json" --tls --cafile "$ORDERER_CA" --peerAddresses localhost:7051 --tlsRootCertFiles "$PEER0_ORG1_CA" --peerAddresses localhost:9051 --tlsRootCertFiles "$PEER0_ORG2_CA"
  state="$(peer chaincode query -C "$CHANNEL" -n "$CHAINCODE" -c "$query_json")"
  jq -e '.status == "CLEARED"' <<< "$state" >/dev/null
  echo "Verified attestation publish → dispute → root clear: $attestation_id"
  printf '| Consortium lifecycle | `%s` | ACTIVE → DISPUTED → CLEARED | Verified |\n' "$attestation_id" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
}

publish_dispute_resolve

if ((${#COMMIT_LATENCIES[@]})); then
  sorted="$(printf '%s\n' "${COMMIT_LATENCIES[@]}" | sort -n)"
  count="${#COMMIT_LATENCIES[@]}"
  p50_index=$(( (count + 1) / 2 )); p95_index=$(( (95 * count + 99) / 100 )); p99_index=$(( (99 * count + 99) / 100 ))
  p50="$(sed -n "${p50_index}p" <<< "$sorted")"; p95="$(sed -n "${p95_index}p" <<< "$sorted")"; p99="$(sed -n "${p99_index}p" <<< "$sorted")"
  echo "DRUNIX peer invoke latency (n=$count): p50=${p50}ms p95=${p95}ms p99=${p99}ms"
  printf '\nDRUNIX peer invoke latency (n=%s): p50=%sms, p95=%sms, p99=%sms.\n' "$count" "$p50" "$p95" "$p99" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
fi
