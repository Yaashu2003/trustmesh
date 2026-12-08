# TrustMesh prototype: what runs and how the pieces connect

TrustMesh is a synthetic UPI pre-settlement fraud-screening prototype. It is not connected to live bank rails. The app runs as a Node.js process; its DRUNIX chaincode was also deployed and exercised against a local two-organization Docker test network and the public GitHub Actions test network.

## Technical architecture and request pipeline

![TrustMesh technical architecture diagram showing the browser workbench, Node API, synthetic graph store, three risk agents, DRUNIX transaction gate and audit readback, plus the UMI approve-only settlement gate](docs/images/trustmesh-technical-architecture.svg)

The regular browser request path includes DRUNIX. The API enriches requests with synthetic account and relationship context, runs all three scoring agents, applies policy, invokes the DRUNIX `TransactionGate`, and reads the committed decision and `AuditTrail` back before returning a successful result. Analyst review actions are committed and verified too. GitHub Actions provides a separate clean-network smoke run.

At startup, `server/data-store.cjs` generates synthetic accounts, merchants, devices, SIM identities and payment history, then prepares indexes used by neighborhood graph queries, search and account profiles. `GET /api/graph` returns the focused nodes, payment edges and identity links for the UI. The graph agent evaluates network patterns from the same underlying synthetic data. A graph is therefore available as soon as the UI/API finish loading; screening a transaction adds a new relationship and recent risk evidence.

### Pipeline stages

| Stage | Request or module | Work performed | Output |
|---|---|---|---|
| UI | `public/app.js` | Sends sender, payee, amount and selected signals; requests graph/search data | Form request and graph view |
| API boundary | `POST /api/transactions/analyze` in `server.js` | Validates the body and resolves the sender/payee against seeded entities | Normalized synthetic transaction |
| Feature context | `server/data-store.cjs` | Loads account profile, recent payment history, device/SIM and neighborhood edges | Agent feature context |
| Parallel risk analysis | `server/agents/transaction-pattern.cjs`, `behavioral-biometric.cjs`, `graph-network.cjs` | Scores transaction behavior, identity signals and network structure independently | Three scores with reason lists |
| Policy | `server/agents/orchestrator.cjs` | Applies the maximum-score veto and blended-risk thresholds | `APPROVE`, `HOLD` or `BLOCK` |
| DRUNIX policy/context | `server/ledger/drunix-client.cjs`, `TransactionGate` | Checks shared registry and account state before scoring; chaincode rechecks policy and cross-org velocity after scoring | Ledger-backed risk context and enforcement |
| Local response | `server.js`, `data/` | Updates recent decisions, held queue or block journal and audit/registry records | JSON response, updated tabs and graph |
| Ledger integration | `server/ledger/drunix-client.cjs` + `chaincode/trustmesh/` | Submits each screening and review, then verifies on-chain readback | Transaction gate, fraud registry, and audit entries |
| Settlement release | `AuthorizeSettlement`, `ConfirmSettlement` | Locks an approved decision to a UMI settlement ID before POST; records UMI request reference after acceptance | Anti-replay lock and settlement audit events |
| Optional private evidence | DRUNIX transient map + `TrustMeshPrivateEvidence` collection | Stores one-way device/SIM hashes and a signal mask when explicitly enabled | Private forensic evidence; no raw identifiers |
| UMI settlement gate | `server/ledger/umi-client.cjs` | Screens the SI13 payment before staging `ReqSettle`; explicit submit action only for APPROVE | UMI async request status (not final-settlement proof) |

### System boundaries

- The graph UI is an interactive ego-network view around a selected account or merchant, not a fixed overview visualization of every seeded edge at once. Change graph depth to expand its local neighborhood.
- Local storage adapters are development implementations. The prototype does not start a KeyDB or YugabyteDB server, gRPC inference service, ONNX model host or Kubernetes cluster.
- The app does not access bank UPI rails. Synthetic identities and payments are for demonstration; approvals in this prototype are not real settlements.
- DRUNIX does not run the machine learning or build the browser knowledge graph. It supplies shared policy enforcement, cross-org account velocity, registry state, immutable decision/review records, and optional private evidence around the off-chain model.
- The optional private collection must be deployed with `chaincode/trustmesh/collections_config.json`; private evidence is disabled by default.
- For screenshot-based walkthroughs of an APPROVE, HOLD and BLOCK case, see the [example runs](docs/EXAMPLE_RUNS.md) and the visual captures embedded in the [README](README.md#example-runs).

## Components

| Layer | What is present | What it does |
|---|---|---|
| Frontend | `public/index.html`, `public/app.js`, `public/app.css` | Analyst workbench for payment screening, knowledge-graph exploration, review queue, recent decisions, fraud registry and audit history. It calls the local JSON API. |
| HTTP/API backend | `server.js` | Serves the UI and API, validates/analyzes incoming payment requests, coordinates agents, stores decision/review state, and exposes graph/search/audit endpoints. |
| Synthetic data | `server/data-store.cjs` | Creates deterministic accounts, merchants, devices, SIM identities, banks and payment edges. Default is 300,000 synthetic transactions; configurable up to 500,000. |
| Transaction-pattern agent (TVP) | `server/agents/transaction-pattern.cjs` | Scores amount vs account average, recent outgoing velocity and unusual payment hour. |
| Behavioral agent | `server/agents/behavioral-biometric.cjs` | Scores new device/SIM, impossible travel, scripted interaction and device sharing. |
| Graph/network agent | `server/agents/graph-network.cjs` | Evaluates payment cycles, fan-in, pass-through behavior, shared-device links and two-hop risk propagation over the entity graph. |
| Decision orchestrator | `server/agents/orchestrator.cjs` | Blends the three scores. Any maximum score above 0.85 vetoes to `BLOCK`; otherwise blended risk above 0.60 becomes `HOLD`; remaining payments are `APPROVE`. |
| Local storage adapters | `server/storage/` and `data/` | In-memory KeyDB-like profile and graph adapters support the prototype. Local decisions, reviews and audit/registry records persist under `data/` (ignored by Git). These are not deployed KeyDB/YugabyteDB services. |
| Ledger contracts | `chaincode/trustmesh/*.go` | Go chaincode defines `TransactionGate`, `FraudRegistry`, and `AuditTrail`. `Evaluate` checks score ranges and deterministic policy, checks the registry, prevents duplicate transaction IDs, and writes the decision and audit record to ledger state. |
| DRUNIX network integration | `server/ledger/`, `drunix-platform/` fork + GitHub Actions workflow | The Node adapter invokes chaincode and queries committed state; workflow runs provide a clean temporary network. No real payments move. |

## Knowledge graph

The graph is an entity relationship view, not a standard chart. Nodes represent synthetic accounts, merchants, devices and SIM identities. Directed edges represent payments; identity links represent shared device/SIM evidence. Selecting an entity focuses the graph and its details. Risk analysis uses recent payment structure, including cycles, high fan-in and near-balanced pass-through flows, plus shared-device links. The UI graph is served by `GET /api/graph`; entity detail/search use `GET /api/entities/:id` and `GET /api/search?q=...`.

## Payment decision flow

1. The frontend posts a payment and optional risk signals to `POST /api/transactions/analyze`.
2. The backend constructs a synthetic transaction and runs TVP, behavioral and graph agents.
3. The orchestrator returns `APPROVE`, `HOLD` or `BLOCK` with scores and explanations.
4. The workbench displays the result. `HOLD` goes to analyst review; approval commits the prototype decision, while rejection blocks and adds the payee to the local registry.
5. The Node adapter submits a privacy-preserving attestation with account hashes and scores to `TransactionGate:Evaluate`, then queries `TransactionGate:ReadDecision` and `AuditTrail:Read`. The API only reports success after matching readback. Review invokes `TransactionGate:ResolveHold` and verifies the separate review audit entry.

## Run locally

Requirements: Node.js 20 or newer. DRUNIX screening-ledger mode also needs Docker, Go, and a deployed DRUNIX test network; UMI settlement gating additionally needs `TRUSTMESH_UMI_MODE=required` and an explicit `UMI_RISK_PARTY_MAP`. Set `TRUSTMESH_DRUNIX_MODE=off` when the host cannot reach a DRUNIX peer; UMI mode remains independently configured.

```powershell
npm start
```

Open `http://127.0.0.1:4173`. To choose a smaller dataset, set `TRUSTMESH_TRANSACTIONS` before starting (for example `5000`); `PORT` changes the port and `HOST` controls the bind address (defaults to `127.0.0.1`). The in-memory graph is rebuilt at startup. Decision/audit files under `data/` persist between starts.

## Example inputs

Screen these in the frontend payment form. Signal checkboxes are false unless enabled. These seeded examples are also in the README.

| Scenario | Sender → recipient | Amount | Signals | Expected |
|---|---|---:|---|---|
| Familiar purchase | `acc_000001` → `mer_001` | ₹750 | None | `APPROVE` |
| New device and SIM | `acc_000001` → `mer_001` | ₹1,500 | `newDevice`, `newSim` | `HOLD` |
| Mule-ring transfer | `mule_01_a` → `mule_01_b` | ₹9,850 | `newDevice`, `newSim`, `impossibleTravel`, `scriptedInput` | `BLOCK` |

The API equivalents are:

```json
{"from":"acc_000001","to":"mer_001","amount":750}
```

```json
{"from":"acc_000001","to":"mer_001","amount":1500,"newDevice":true,"newSim":true}
```

```json
{"from":"mule_01_a","to":"mule_01_b","amount":9850,"newDevice":true,"newSim":true,"impossibleTravel":true,"scriptedInput":true}
```

For a reviewable network-ledger example, start the manual workflow [here](https://github.com/Yaashu2003/drunix/actions/workflows/trustmesh-testnet-smoke.yml). It submits the same three cases and prints transaction IDs and ledger verification in the run summary. The public runner is temporary; its test ledger is removed when the workflow tears down the network.

The local DRUNIX network uses the fork in `drunix-platform/`, Docker Compose services for two organizations (peers/orderer, YugabyteDB and KeyDB), and the Go contracts in `chaincode/trustmesh/`. It was started locally through Docker Desktop and Ubuntu 24.04 WSL. Because Docker Desktop exposes its WSL engine through a proxy socket on this machine, the local Compose setup uses Docker Desktop's `/run/desktop/mnt/host` mount paths. That is a machine-specific setup; the public workflow provides the portable, reproducible network setup.

### Verified DRUNIX run

On 2026-11-19, workflow run [44453878225](https://github.com/Yaashu2003/drunix/actions/runs/44453878225) completed successfully. Each transaction was submitted to the two-organization DRUNIX test network and then read back from both `TransactionGate` and `AuditTrail`:

| Example | Ledger transaction ID | Decision | Result |
|---|---|---|---|
| Familiar purchase | `screen_faf345b4-027` | `APPROVE` | Verified in payment state and audit history |
| New device and SIM | `screen_97211460-d0e` | `HOLD` | Verified in payment state and audit history |
| Mule-ring transfer | `screen_20fa4dd6-6cc` | `BLOCK` | Verified in payment state and audit history |

These IDs are from that ephemeral run; later workflow runs generate new IDs and a fresh ledger.

### Verified local Docker run

On 2026-11-19, the local Docker network started, deployed TrustMesh, and accepted the same three API-screened scenarios. Each result was queried back from `TransactionGate` and `AuditTrail`:

| Example | Local ledger transaction ID | Decision | Result |
|---|---|---|---|
| Familiar purchase | `screen_6442e5d0-eba` | `APPROVE` | Verified in payment state and audit history |
| New device and SIM | `screen_0eace015-3df` | `HOLD` | Verified in payment state and audit history |
| Mule-ring transfer | `screen_9b4732e6-57f` | `BLOCK` | Verified in payment state and audit history |

The local network is a developer sandbox. These writes do not touch real payment rails; restarting it with cleared volumes creates a fresh ledger.

## API map

- `GET /api/health`, `/api/overview`
- `GET /api/graph?focus=...&hops=...`, `/api/entities/:id`, `/api/search?q=...`
- `GET /api/transactions`, `/api/reviews`, `/api/registry`, `/api/audit`, `/api/blocks`
- `POST /api/transactions/analyze`
- `POST /api/reviews/:id` to approve a held payment; `POST /api/reviews/reject` to reject it and register the payee

## Scope and deployment boundary

The workbench uses synthetic data and a local DRUNIX development network. It does not claim live UPI access, production identity verification, deployed KeyDB/YugabyteDB services, hosted gRPC inference, ONNX model serving, Kubernetes orchestration, or a persistent production DRUNIX network. Those require real services, credentials, infrastructure and security review.

### Nfinite UMI Playground compatibility

The Nfinite page at `https://sandbox.nfinite.in/umi5000/umi-playground` is a separate UMI Delivery-versus-Payment playground. Its API Explorer exposes UMI requests such as `ReqTransact` and `ReqSettle`, plus RTSP endpoints. This repository does not host the TrustMesh UI inside that page; the UI remains served by the TrustMesh Node app. The adapter includes a read-only SBI RTSP health check; requests from the current app runtime now time out, so configure outbound access from the Node server host before attempting a sandbox submission. A successful health check confirms endpoint reachability only, not a UMI ledger write or settlement.

`server/ledger/umi-client.cjs` implements a separate UMI adapter. It validates the `ReqSettle` STT3 body, extracts the SI13 amount and wallet parties, maps those parties through `UMI_RISK_PARTY_MAP`, and runs the existing risk agents. Only APPROVE is staged for a separate operator submit action. HOLD is attached to the analyst review item and becomes staged only after approval; BLOCK and analyst rejection are never submitted. The API calls `POST /ReqSettle/{settlement-id}?action=STT3&type={assetType}` with `UseCase-Id` and the supplied request body. The UMI request is asynchronous, so TrustMesh labels an HTTP success as `SUBMITTED`; this adapter does not claim final on-chain settlement verification. See the README for run configuration and the operator flow.
