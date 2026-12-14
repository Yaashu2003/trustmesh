# TrustMesh

TrustMesh is a local prototype for pre-settlement payment-risk screening and cross-bank fund-flow provenance. It combines a synthetic four-bank network, explainable risk agents, a fast local path, time-limited pseudonymous attestations, proportional taint accounting, analyst review, and a hash-linked audit journal.

This README contains real screenshots from three runs of the working website. For the full walkthrough, see [Example runs](docs/EXAMPLE_RUNS.md); for the technical pipeline diagram and component design, see [ARCHITECTURE.md](ARCHITECTURE.md).

## Run

Requires Node.js 20 or newer. The prototype uses only Node's built-in modules.

Configure a token key before starting. For local-only development, the app can create a temporary key (tokens change after restart):

```powershell
$env:TRUSTMESH_ALLOW_DEV_KEY = '1'
npm start
```

For a stable deployment, set `TRUSTMESH_HMAC_KEY` to at least 32 random bytes and optionally `TRUSTMESH_KEY_ID`. The server refuses startup without one of these key configurations.

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). By default the server generates 300,000 synthetic transactions. Set `TRUSTMESH_TRANSACTIONS` (1,000–500,000) and `PORT` to adjust the local run. Clean UPI payments use the local fast path; cross-rail exits and flows with taint, roles, active attestations, or stale intelligence escalate to DRUNIX when enabled. Set `TRUSTMESH_DRUNIX_MODE=off` for local-only development; escalated cases then fail closed.

## Workbench

- Screen a payment from a synthetic account to another account or merchant.
- Add new-device, SIM-change, impossible-travel, and scripted-interaction signals.
- Explore the knowledge graph: directed payment edges, shared-device/SIM identity links, account/merchant/device/SIM nodes, and entity inspection.
- Review held payments. Analyst approval commits them; rejection adds the payee to the fraud registry.
- Inspect recent decisions, review queue, registry, and the tamper-evident audit trail.
- Follow settled transfers in Money trail and inspect ACTIVE, DISPUTED, CLEARED, and EXPIRED attestations.
- Choose UPI, simulated IMPS, or simulated NEFT for screening. UMI remains a separate sandbox preflight.

## Try these sample payments

Enter the IDs and amount in the workbench. Optional signal checkboxes are off unless noted. These examples use seeded synthetic entities; expected outcomes below were checked against the local agent pipeline.

| Scenario | Sender | Payee | Amount | Signals | Expected result |
|---|---|---|---:|---|---|
| Familiar purchase | `acc_000001` | `mer_001` | ₹750 | None | **APPROVE** (low risk) |
| New device and SIM | `acc_000001` | `mer_001` | ₹1,500 | Enable **New or unrecognised device** and **SIM changed recently** | **HOLD** for analyst review |
| Mule ring transfer | `mule_01_a` | `mule_01_b` | ₹9,850 | Enable all four signals | **BLOCK** before settlement |

For the HOLD example, open **Review queue** to approve or reject the payment. For the mule-ring case, the graph starts on `mule_01_a`; click **Network overview** to return there after navigating elsewhere.

The same screening API accepts these JSON bodies at `POST /api/transactions/analyze`:

```json
{"from":"acc_000001","to":"mer_001","amount":750}
```

```json
{"from":"acc_000001","to":"mer_001","amount":1500,"newDevice":true,"newSim":true}
```

```json
{"from":"mule_01_a","to":"mule_01_b","amount":9850,"newDevice":true,"newSim":true,"impossibleTravel":true,"scriptedInput":true}
```

## Example runs

The images below are **screenshots of the running TrustMesh website**, not conceptual drawings. Each shows the live knowledge graph, the payment form with its example input, and the resulting decision row. The captures were made against a fresh 10,000-payment synthetic network; accounts and transfers are simulated.

### Scenario 1 — Familiar merchant payment · APPROVE

![Website screenshot: the TrustMesh graph focused on acc_000001 beside the payment form for acc_000001 to mer_001, ₹750, with all risk signals off; the latest decision is APPROVE](docs/images/example-run-1-approve.png)

**Input:** `acc_000001` → `mer_001`, ₹750, no risk signals. The graph shows the seeded account and merchant neighborhood. The newest row is **APPROVE** at 8% risk because this is the low-risk baseline in the synthetic profile.

### Scenario 2 — New device and SIM · HOLD

![Website screenshot: the TrustMesh graph beside the acc_000001 to mer_001 payment form for ₹1,500 with new-device and SIM-change signals enabled; the latest decision is HOLD](docs/images/example-run-2-hold.png)

**Input:** `acc_000001` → `mer_001`, ₹1,500; enable **New or unrecognised device** and **SIM changed recently**. The newest row is **HOLD** at 61% risk and the Review queue counter increases. Click **Review queue** to inspect and resolve it as an analyst. Rejection adds the payee to the local fraud registry.

### Scenario 3 — Mule-ring transfer · BLOCK

![Website screenshot: the TrustMesh knowledge graph shows a red three-account mule ring beside a mule_01_a to mule_01_b payment form for ₹9,850 with all four signals checked; the latest decision is BLOCK](docs/images/example-run-3-mule-block.png)

**Input:** `mule_01_a` → `mule_01_b`, ₹9,850; enable all four signals. The graph focuses on the seeded mule ring and shows its red payment paths and identity neighbors. The newest row is **BLOCK** at 100% risk, with **Stopped before settlement** status.

See [Example runs](docs/EXAMPLE_RUNS.md) for the complete click-by-click explanation and graph-reading guide. The technical architecture diagram is in [ARCHITECTURE.md](ARCHITECTURE.md#technical-architecture-and-request-pipeline).

## Backend

- `server.js` — HTTP API, synthetic network initialization, transaction screening, decision persistence, review operations, and static UI host.
- `server/data-store.cjs` — deterministic seeded 300k-transaction network and indexed graph/search data.
- `server/agents/transaction-pattern.cjs` — amount, velocity, and time-of-day scoring.
- `server/agents/behavioral-biometric.cjs` — device, SIM, location-velocity, and device-sharing scoring.
- `server/agents/graph-network.cjs` — cross-bank cycle/fan-in analysis and two-hop message passing.
- `server/agents/orchestrator.cjs` and `policy-orchestrator.cjs` — local score blending, step-up, and consortium escalation policy.
- `server/events/`, `server/storage/event-store.cjs`, `server/taint/`, `server/graph/` — canonical event lifecycle, bounded adjacency, proportional taint, trail stitching, and GraphPrint metrics.
- `chaincode/trustmesh/risk_attestation.go` and `server/ledger/consortium-consumer.cjs` — expiring dispute/clear lifecycle and checkpointed cache updates.
- `server/storage/` — KeyDB-like profile cache and Yugabyte-style graph development adapters.
- `api/agent.proto` — gRPC inference boundary contract.
- `chaincode/trustmesh/` — Go chaincode contracts for transaction gate, fraud registry, and audit trail.

`server/ledger/umi-client.cjs` implements the Nfinite UMI ReqSettle adapter and APPROVE-only staging gate.

## API

- `GET /api/health`, `/api/overview`, `/api/graph`, `/api/search?q=...`, `/api/consumer/status`
- `GET /api/umi/status`, `/api/umi/health`, `/api/umi/pending`, `/api/umi/records`
- `GET /api/entities/:id`, `/api/transactions`, `/api/reviews`, `/api/registry`, `/api/audit`, `/api/blocks`
- `POST /api/transactions/analyze` — run the local gate and include `path: FAST | CONSORTIUM` in the result.
- `POST /api/events/settle`, `POST /api/events/reverse`, `GET /api/trail?root=...`, `GET /api/taint/:token`
- `POST /api/attestations`, `POST /api/attestations/:id/dispute`, `POST /api/attestations/:rootId/resolve`, `GET /api/attestations`
- `POST /api/umi/preflight` — screen a UMI ReqSettle request and stage only an APPROVE.
- `POST /api/umi/submit` — explicitly submit an approved staged request to UMI ReqSettle.
- `POST /api/reviews/:id` — approve a held item and commit it.
- `POST /api/reviews/reject` — reject a held item and register its payee.

Decision records, registry changes, and approved local block records append to ignored files under `data/`.

## DRUNIX integration

Every payment screened from the UI/API is submitted to the local DRUNIX test network by default. The Node API computes the three-agent decision, invokes `TransactionGate:Evaluate`, then queries `TransactionGate:ReadDecision` and `AuditTrail:Read`. Only after that readback matches does it record a successful decision in the workbench. Approve/reject actions on held payments invoke `TransactionGate:ResolveHold` and verify the review audit entry. A rejected payee is registered by chaincode. The **DRUNIX ledger** tab lists verified ledger writes. Sender and receiver identifiers are SHA-256 hashed before they are placed on-chain.

### DRUNIX across the model pipeline

DRUNIX is used as a shared policy and evidence layer around the off-chain risk agents; model inference and the interactive graph remain in the Node application. The flow now uses DRUNIX at several stages:

1. **Context before scoring:** the adapter checks the shared fraud registry and reads the sender's pseudonymous on-chain risk profile.
2. **Enforcement after scoring:** `TransactionGate:Evaluate` recomputes the deterministic maximum/blended-score policy, updates a cross-organization sender velocity profile, and may escalate an otherwise approved transfer to HOLD. It stores the attestation and audit record.
3. **Analyst review:** `ResolveHold` commits the analyst outcome and adds rejected payees to the shared fraud registry.
4. **Settlement release:** for UMI DvP only, `AuthorizeSettlement` locks a DRUNIX APPROVE to one settlement ID before the UMI request is sent. After UMI accepts the request, `ConfirmSettlement` records the returned request reference and appends a second audit event. This records submission, not final settlement.
5. **Private forensic evidence (optional):** when `TRUSTMESH_DRUNIX_PRIVATE_EVIDENCE=on`, only hashes of device/SIM identifiers and a signal mask are passed in the transient map to the `TrustMeshPrivateEvidence` collection. Raw device/SIM identifiers are not written to the ledger.

The **DRUNIX ledger** view exposes the integration capabilities. `GET /api/drunix/state` reads decisions, open holds, registry entries, and audit records from chaincode; it is read-only. DRUNIX's built-in KeyDB transient-data path and StateDB backend provide the network-level storage methods. TrustMesh does not claim it has deployed standalone KeyDB or YugabyteDB services outside the DRUNIX network.

The optional private collection must be included when deploying the chaincode, for example with `-cccg chaincode/trustmesh/collections_config.json`. Keep private evidence disabled unless the test network is configured with that collection.

The network, payments, and identities are synthetic. This is not connected to live bank rails. `TRUSTMESH_DRUNIX_MODE=off` is available for UI-only development; it skips blockchain writes and labels the resulting decisions local-only.

### Run with a local DRUNIX network

Start Docker Desktop and the DRUNIX test network, then deploy `chaincode/trustmesh` to channel `mychannel` under chaincode name `trustmesh`. Start TrustMesh in the same Linux/WSL environment that can run the DRUNIX `peer` CLI:

```bash
TRUSTMESH_DRUNIX_MODE=required \
DRUNIX_TEST_NETWORK=/path/to/drunix-platform/drunix-network/test-network \
DRUNIX_CHANNEL=mychannel \
DRUNIX_CHAINCODE=trustmesh \
npm start
```

`GET /api/health` reports the configured mode. A successful screen response contains `ledger.verified: true`. In required mode an unavailable peer returns a service error instead of presenting an uncommitted transaction as ledger verified.

### Run the on-chain DRUNIX smoke workflow

The [Yaashu2003/drunix fork](https://github.com/Yaashu2003/drunix) includes a manual GitHub Actions workflow: [TrustMesh on DRUNIX test network](https://github.com/Yaashu2003/drunix/actions/workflows/trustmesh-testnet-smoke.yml). It runs the same chaincode integration against an ephemeral two-organization test network.

### Nfinite UMI Playground

The Nfinite [UMI Playground](https://sandbox.nfinite.in/umi5000/umi-playground) is a separate Delivery-versus-Payment sandbox. Its API Explorer lists UMI endpoints such as `ReqTransact` and `ReqSettle` and RTSP endpoints. TrustMesh keeps its DRUNIX decision audit and now also includes a distinct UMI settlement adapter. It does not run inside the Playground page. The adapter checks the documented SBI RTSP health endpoint, but the current app runtime's outbound request times out; configure network access from the Node server host before submitting. See [UMI compatibility and the pre-settlement boundary](ARCHITECTURE.md#nfinite-umi-playground-compatibility).

TrustMesh now includes a separate UMI settlement gate. It screens the `SI13` payment amount from a UMI `ReqSettle` STT3 JSON body, maps its wallet parties to TrustMesh synthetic profiles, and stages only an `APPROVE` result. `HOLD` waits for the analyst review action; `BLOCK` never creates a settlement entry. A staged request is sent only after an operator clicks **Submit ReqSettle** in the **UMI settlements** tab. That final action writes to the external sandbox; it has not been triggered as part of this code verification.

Configure the UMI connection and map the sample DvP participants to synthetic profiles before starting the app:

```powershell
$env:TRUSTMESH_UMI_MODE = 'required'
$env:UMI_API_BASE_URL = 'https://sandbox.nfinite.in/umi5000/umi/v1/org1'
$env:UMI_RISK_PARTY_MAP = '{"org2@wcbdc.in":"acc_000001","org1@wcbdc.in":"acc_000002"}'
npm start
```

The adapter reads `paymentAmount`, `sender`, and `receiver` from the SI13 instruction. Mapping keys must match the UMI wallet address or custodian address; values must be valid TrustMesh account IDs. Open the screen form's **Screen a UMI DvP settlement** section and paste the request body from API Explorer → **ReqSettle**. The settlement id, asset type, and UseCase-Id must match that request. Screen it first; after APPROVE, open **UMI settlements** and explicitly submit it. A UMI HTTP success is shown as **SUBMITTED**, not as final settlement confirmation, because UMI requests are asynchronous. Existing review approval stages a held UMI request but does not submit it. Staged request bodies stay in server memory and are cleared when the server restarts; the local JSONL history stores status metadata only.

For a deployment that only has the UMI sandbox and not a reachable local DRUNIX peer, set `TRUSTMESH_DRUNIX_MODE=off`; UMI screening and the submit gate still work, while the DRUNIX ledger tab is clearly local-only. If both ledgers are available, leave DRUNIX mode at `required` to record the TrustMesh decision there as well.

The runner is temporary and tears down the network after the run. These are real ledger writes in an isolated DRUNIX test network, not real UPI transfers. Standard GitHub-hosted runners are free for public repositories; the workflow doesn't use Docker Desktop subscriptions or paid services. See [GitHub Actions billing](https://docs.github.com/en/actions/concepts/billing-and-usage).

The workflow passed on 2026-11-19: familiar purchase `APPROVE`, new-device/SIM `HOLD`, and mule-ring `BLOCK` were each confirmed from both payment state and `AuditTrail`. See the [successful run](https://github.com/Yaashu2003/drunix/actions/runs/44453878225) and the [architecture guide](ARCHITECTURE.md) for transaction IDs.

## Thesis

Real-time payment rails settle in seconds, while recovery coordination takes hours. Each bank sees one leg of a laundering flow, and shared registries identify suspicious accounts without showing how tainted value moves onward. TrustMesh adds a privacy-preserving provenance layer: banks retain identities, balances, and histories locally, while time-limited attestations share pseudonymous tokens, tainted amounts, root cases, and hop information. A downstream bank can step up an account with an account-takeover signal and hold an exit when a verified, active mandate applies.

Three commitments guide this prototype: routine clean UPI payments use a local fast path; alerts have an expiry and can be disputed or cleared with their root case; and proportional taint is presented as risk accounting rather than proof of the identity of specific rupees. A missing cache or unavailable ledger does not count as a clean signal.

## Limitations

- A 95% fast-path share is a target, not a measured result. `npm run benchmark:fastpath` reports the supplied mix and its measurements; it does not tune toward a target.
- IMPS and NEFT are simulated. UMI is a sandbox preflight and operator submission flow, not live settlement switching.
- Proportional taint is a risk-accounting model, not legal tracing of specific rupees.
- DPIP integration is a mock adapter boundary. No national API is connected.
- KeyDB and YugabyteDB remain in-memory/local development adapters. The SQL file documents an event table shape; it is not an active database connection.
- The offline GraphPrint script is a lightweight stand-in for a Spark GraphFrames batch job, not a distributed graph engine.
- Validate current RBIH/DPIP/I4C descriptions with primary sources before external submission.

## Added API routes

- `POST /api/events/settle`, `POST /api/events/reverse`
- `GET /api/trail?root=...`, `GET /api/taint/:token`
- `POST /api/attestations`, `POST /api/attestations/:id/dispute`, `POST /api/attestations/:rootId/resolve`, `GET /api/attestations`
- `GET /api/consumer/status`
