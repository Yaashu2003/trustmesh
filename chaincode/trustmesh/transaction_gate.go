package main

import (
	"encoding/json"
	"fmt"
	"math"
	"time"

	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

const (
	privateEvidenceCollection = "TrustMeshPrivateEvidence"
	crossBankVelocityWindowSec = int64(120)
	crossBankVelocityHoldLimit = 4
)

type TransactionGate struct{ contractapi.Contract }

// Evaluate applies the deterministic policy, cross-bank velocity checks, and FraudRegistry rules before settlement.
// Model inference runs outside chaincode; DRUNIX endorsers validate policy, cross-bank velocity, and optional private evidence.
func (c *TransactionGate) Evaluate(ctx contractapi.TransactionContextInterface, raw string) (*RiskAttestation, error) {
	var a RiskAttestation
	if err := json.Unmarshal([]byte(raw), &a); err != nil {
		return nil, fmt.Errorf("invalid risk attestation: %w", err)
	}
	if a.TransactionID == "" || a.SenderHash == "" || a.ReceiverHash == "" || a.AmountPaise <= 0 {
		return nil, fmt.Errorf("transaction id, account hashes and positive amount are required")
	}
	if a.Verdict != "APPROVE" && a.Verdict != "HOLD" && a.Verdict != "BLOCK" {
		return nil, fmt.Errorf("unsupported verdict %q", a.Verdict)
	}
	for _, score := range []float64{a.TVP, a.Behavior, a.Graph} {
		if math.IsNaN(score) || score < 0 || score > 1 {
			return nil, fmt.Errorf("agent scores must be between 0 and 1")
		}
	}
	for _, accountHash := range []string{a.SenderHash, a.ReceiverHash} {
		blocked, err := ctx.GetStub().GetState("registry:" + accountHash)
		if err != nil {
			return nil, fmt.Errorf("read FraudRegistry: %w", err)
		}
		if blocked != nil {
			a.Verdict = "BLOCK"
			a.Reason = "Shared FraudRegistry pre-check"
			break
		}
	}
	if a.Reason != "Shared FraudRegistry pre-check" {
		maximum := math.Max(a.TVP, math.Max(a.Behavior, a.Graph))
		mean := (a.TVP + a.Behavior + a.Graph) / 3
		blended := 0.6*maximum + 0.4*mean
		expected := "APPROVE"
		if maximum > 0.85 {
			expected = "BLOCK"
		} else if blended > 0.6 {
			expected = "HOLD"
		}
		if a.Verdict != expected {
			return nil, fmt.Errorf("verdict %s does not match deterministic policy %s", a.Verdict, expected)
		}
	}
	prior, err := ctx.GetStub().GetState("payment:" + a.TransactionID)
	if err != nil {
		return nil, fmt.Errorf("check duplicate transaction: %w", err)
	}
	if prior != nil {
		return nil, fmt.Errorf("transaction %s has already been evaluated", a.TransactionID)
	}

	txTime, err := ctx.GetStub().GetTxTimestamp()
	if err != nil {
		return nil, err
	}
	nowSec := txTime.AsTime().Unix()
	nowISO := txTime.AsTime().UTC().Format(time.RFC3339Nano)
	actorOrg, err := ctx.GetClientIdentity().GetMSPID()
	if err != nil {
		return nil, err
	}

	// Update cross-bank sender velocity & risk profile on DRUNIX StateDB
	profile, err := c.updateAccountProfile(ctx, a.SenderHash, a.Verdict, a.AmountPaise, actorOrg, nowSec, nowISO)
	if err != nil {
		return nil, err
	}
	a.CrossBankVelocity = len(profile.RecentTimestamps)
	if a.Verdict == "APPROVE" && a.CrossBankVelocity >= crossBankVelocityHoldLimit {
		a.Verdict = "HOLD"
		a.Reason = fmt.Sprintf("DRUNIX cross-bank velocity rule: %d transfers in %ds", a.CrossBankVelocity, crossBankVelocityWindowSec)
	}

	// Store optional confidential forensic evidence in DRUNIX's KeyDB-backed transient collection
	if err := c.persistTransientEvidence(ctx, a.TransactionID, actorOrg, nowISO); err != nil {
		return nil, err
	}

	if a.Verdict == "BLOCK" && a.Reason != "Shared FraudRegistry pre-check" {
		if err := (&FraudRegistry{}).Register(ctx, a.ReceiverHash, a.Reason); err != nil {
			return nil, fmt.Errorf("register blocked receiver: %w", err)
		}
	}
	encoded, err := json.Marshal(a)
	if err != nil {
		return nil, err
	}
	if err := ctx.GetStub().PutState("payment:"+a.TransactionID, encoded); err != nil {
		return nil, fmt.Errorf("write payment decision: %w", err)
	}
	record := AuditRecord{
		ID: a.TransactionID, TransactionID: a.TransactionID, Verdict: a.Verdict,
		Attestation: a, ActorOrg: actorOrg, CreatedAt: nowISO,
	}
	auditJSON, err := json.Marshal(record)
	if err != nil {
		return nil, err
	}
	if err := ctx.GetStub().PutState("audit:"+a.TransactionID, auditJSON); err != nil {
		return nil, fmt.Errorf("write AuditTrail decision: %w", err)
	}
	return &a, nil
}

func (c *TransactionGate) updateAccountProfile(ctx contractapi.TransactionContextInterface, accountHash, verdict string, amountPaise int64, actorOrg string, nowSec int64, nowISO string) (*AccountRiskProfile, error) {
	key := "acct:" + accountHash
	raw, err := ctx.GetStub().GetState(key)
	if err != nil {
		return nil, fmt.Errorf("read account risk profile: %w", err)
	}
	profile := AccountRiskProfile{AccountHash: accountHash, RecentTimestamps: []int64{}}
	if raw != nil {
		if err := json.Unmarshal(raw, &profile); err != nil {
			return nil, err
		}
	}
	cutoff := nowSec - crossBankVelocityWindowSec
	filtered := make([]int64, 0, len(profile.RecentTimestamps)+1)
	for _, ts := range profile.RecentTimestamps {
		if ts >= cutoff {
			filtered = append(filtered, ts)
		}
	}
	filtered = append(filtered, nowSec)
	profile.RecentTimestamps = filtered
	profile.TotalScreened++
	if verdict == "BLOCK" || verdict == "HOLD" {
		profile.TotalFlagged++
	}
	profile.LastOrg = actorOrg
	profile.LastVerdict = verdict
	profile.LastAmountPaise = amountPaise
	profile.UpdatedAt = nowISO
	encoded, err := json.Marshal(profile)
	if err != nil {
		return nil, err
	}
	if err := ctx.GetStub().PutState(key, encoded); err != nil {
		return nil, fmt.Errorf("write account risk profile: %w", err)
	}
	return &profile, nil
}

func (c *TransactionGate) persistTransientEvidence(ctx contractapi.TransactionContextInterface, txID, actorOrg, nowISO string) error {
	transient, err := ctx.GetStub().GetTransient()
	if err != nil || transient == nil {
		return nil
	}
	rawEvidence, ok := transient["evidence"]
	if !ok || len(rawEvidence) == 0 {
		return nil
	}
	var ev PrivateEvidence
	if err := json.Unmarshal(rawEvidence, &ev); err != nil {
		return fmt.Errorf("invalid transient evidence JSON: %w", err)
	}
	ev.TransactionID = txID
	ev.IssuerOrg = actorOrg
	ev.RecordedAt = nowISO
	encoded, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	if err := ctx.GetStub().PutPrivateData(privateEvidenceCollection, "evidence:"+txID, encoded); err != nil {
		return fmt.Errorf("store private evidence in KeyDB transient store: %w", err)
	}
	return nil
}

// ResolveHold records an analyst's final decision for a previously held payment.
// A rejection also adds the payee's pseudonymous hash to the shared fraud registry.
func (c *TransactionGate) ResolveHold(ctx contractapi.TransactionContextInterface, transactionID, verdict, reason string) (*RiskAttestation, error) {
	if transactionID == "" || reason == "" {
		return nil, fmt.Errorf("transaction id and review reason are required")
	}
	if verdict != "APPROVE" && verdict != "BLOCK" {
		return nil, fmt.Errorf("review verdict must be APPROVE or BLOCK")
	}
	raw, err := ctx.GetStub().GetState("payment:" + transactionID)
	if err != nil {
		return nil, err
	}
	if raw == nil {
		return nil, fmt.Errorf("decision %s does not exist", transactionID)
	}
	var attestation RiskAttestation
	if err := json.Unmarshal(raw, &attestation); err != nil {
		return nil, err
	}
	if attestation.Verdict != "HOLD" {
		return nil, fmt.Errorf("decision %s is %s, not HOLD", transactionID, attestation.Verdict)
	}
	attestation.Verdict = verdict
	attestation.Reason = reason
	encoded, err := json.Marshal(attestation)
	if err != nil {
		return nil, err
	}
	if verdict == "BLOCK" {
		if err := (&FraudRegistry{}).Register(ctx, attestation.ReceiverHash, reason); err != nil {
			return nil, fmt.Errorf("register rejected payee: %w", err)
		}
	}
	if err := ctx.GetStub().PutState("payment:"+transactionID, encoded); err != nil {
		return nil, fmt.Errorf("update payment decision: %w", err)
	}
	txTime, err := ctx.GetStub().GetTxTimestamp()
	if err != nil {
		return nil, err
	}
	actorOrg, err := ctx.GetClientIdentity().GetMSPID()
	if err != nil {
		return nil, err
	}
	record := AuditRecord{
		ID: transactionID + ":review", TransactionID: transactionID, Verdict: verdict,
		Attestation: attestation, ActorOrg: actorOrg, CreatedAt: txTime.AsTime().UTC().Format(time.RFC3339Nano),
	}
	auditJSON, err := json.Marshal(record)
	if err != nil {
		return nil, err
	}
	if err := ctx.GetStub().PutState("audit:"+record.ID, auditJSON); err != nil {
		return nil, fmt.Errorf("write review AuditTrail record: %w", err)
	}
	return &attestation, nil
}

// AuthorizeSettlement locks a verified APPROVE decision for a specific UMI settlement ID, preventing double submission.
func (c *TransactionGate) AuthorizeSettlement(ctx contractapi.TransactionContextInterface, transactionID, settlementID string) (*RiskAttestation, error) {
	if transactionID == "" || settlementID == "" {
		return nil, fmt.Errorf("transaction id and settlement id are required")
	}
	raw, err := ctx.GetStub().GetState("payment:" + transactionID)
	if err != nil {
		return nil, err
	}
	if raw == nil {
		return nil, fmt.Errorf("decision %s does not exist on DRUNIX", transactionID)
	}
	var a RiskAttestation
	if err := json.Unmarshal(raw, &a); err != nil {
		return nil, err
	}
	if a.Verdict != "APPROVE" {
		return nil, fmt.Errorf("settlement refused: DRUNIX verdict is %s, not APPROVE", a.Verdict)
	}
	if a.SettlementStatus == "AUTHORIZED" || a.SettlementStatus == "SUBMITTED" {
		return nil, fmt.Errorf("settlement replay blocked: %s is already %s", transactionID, a.SettlementStatus)
	}
	a.SettlementID = settlementID
	a.SettlementStatus = "AUTHORIZED"
	encoded, err := json.Marshal(a)
	if err != nil {
		return nil, err
	}
	if err := ctx.GetStub().PutState("payment:"+transactionID, encoded); err != nil {
		return nil, err
	}
	txTime, err := ctx.GetStub().GetTxTimestamp()
	if err != nil {
		return nil, err
	}
	actorOrg, err := ctx.GetClientIdentity().GetMSPID()
	if err != nil {
		return nil, err
	}
	record := AuditRecord{
		ID: transactionID + ":settle-auth", TransactionID: transactionID, Verdict: a.Verdict,
		Attestation: a, ActorOrg: actorOrg, CreatedAt: txTime.AsTime().UTC().Format(time.RFC3339Nano),
	}
	auditJSON, err := json.Marshal(record)
	if err != nil {
		return nil, err
	}
	if err := ctx.GetStub().PutState("audit:"+record.ID, auditJSON); err != nil {
		return nil, err
	}
	return &a, nil
}

// ConfirmSettlement records external UMI submission proof against the DRUNIX payment record.
func (c *TransactionGate) ConfirmSettlement(ctx contractapi.TransactionContextInterface, transactionID, settlementID, requestID string) (*RiskAttestation, error) {
	if transactionID == "" || settlementID == "" {
		return nil, fmt.Errorf("transaction id and settlement id are required")
	}
	raw, err := ctx.GetStub().GetState("payment:" + transactionID)
	if err != nil {
		return nil, err
	}
	if raw == nil {
		return nil, fmt.Errorf("decision %s does not exist", transactionID)
	}
	var a RiskAttestation
	if err := json.Unmarshal(raw, &a); err != nil {
		return nil, err
	}
	if a.SettlementStatus != "AUTHORIZED" || a.SettlementID != settlementID {
		return nil, fmt.Errorf("settlement %s is not authorized on DRUNIX for %s", settlementID, transactionID)
	}
	a.SettlementStatus = "SUBMITTED"
	a.SettlementReqID = requestID
	encoded, err := json.Marshal(a)
	if err != nil {
		return nil, err
	}
	if err := ctx.GetStub().PutState("payment:"+transactionID, encoded); err != nil {
		return nil, err
	}
	txTime, err := ctx.GetStub().GetTxTimestamp()
	if err != nil {
		return nil, err
	}
	actorOrg, err := ctx.GetClientIdentity().GetMSPID()
	if err != nil {
		return nil, err
	}
	record := AuditRecord{
		ID: transactionID + ":settle-submit", TransactionID: transactionID, Verdict: a.Verdict,
		Attestation: a, ActorOrg: actorOrg, CreatedAt: txTime.AsTime().UTC().Format(time.RFC3339Nano),
	}
	auditJSON, err := json.Marshal(record)
	if err != nil {
		return nil, err
	}
	if err := ctx.GetStub().PutState("audit:"+record.ID, auditJSON); err != nil {
		return nil, err
	}
	return &a, nil
}

func (c *TransactionGate) ReadDecision(ctx contractapi.TransactionContextInterface, transactionID string) (*RiskAttestation, error) {
	raw, err := ctx.GetStub().GetState("payment:" + transactionID)
	if err != nil {
		return nil, err
	}
	if raw == nil {
		return nil, fmt.Errorf("decision %s does not exist", transactionID)
	}
	var result RiskAttestation
	if err := json.Unmarshal(raw, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

func (c *TransactionGate) GetAccountRisk(ctx contractapi.TransactionContextInterface, accountHash string) (*AccountRiskProfile, error) {
	raw, err := ctx.GetStub().GetState("acct:" + accountHash)
	if err != nil {
		return nil, err
	}
	if raw == nil {
		return &AccountRiskProfile{AccountHash: accountHash, RecentTimestamps: []int64{}}, nil
	}
	var profile AccountRiskProfile
	if err := json.Unmarshal(raw, &profile); err != nil {
		return nil, err
	}
	return &profile, nil
}

func (c *TransactionGate) ListDecisions(ctx contractapi.TransactionContextInterface) ([]*RiskAttestation, error) {
	iter, err := ctx.GetStub().GetStateByRange("payment:", "payment:~")
	if err != nil {
		return nil, err
	}
	defer iter.Close()
	results := []*RiskAttestation{}
	for iter.HasNext() {
		item, err := iter.Next()
		if err != nil {
			return nil, err
		}
		var a RiskAttestation
		if err := json.Unmarshal(item.Value, &a); err == nil {
			results = append(results, &a)
		}
	}
	return results, nil
}

func (c *TransactionGate) ListPendingHolds(ctx contractapi.TransactionContextInterface) ([]*RiskAttestation, error) {
	all, err := c.ListDecisions(ctx)
	if err != nil {
		return nil, err
	}
	holds := []*RiskAttestation{}
	for _, a := range all {
		if a.Verdict == "HOLD" {
			holds = append(holds, a)
		}
	}
	return holds, nil
}
