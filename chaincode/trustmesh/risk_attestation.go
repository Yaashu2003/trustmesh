package main

import (
	"encoding/json"
	"fmt"
	"strconv"
	"time"

	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

type ConsortiumRiskAttestationContract struct{ contractapi.Contract }

type ConsortiumRiskAttestation struct {
	EntityToken         string `json:"entityToken"`
	AttestationID       string `json:"attestationId"`
	RootEventID         string `json:"rootEventId"`
	ParentAttestationID string `json:"parentAttestationId,omitempty"`
	HopIndex            int    `json:"hopIndex"`
	TaintedAmountPaise  int64  `json:"taintedAmountPaise"`
	TaintRatioBps       int64  `json:"taintRatioBps"`
	MuleRole            string `json:"muleRole"`
	OriginBank          string `json:"originBank"`
	ReportingBank       string `json:"reportingBank"`
	Rail                string `json:"rail"`
	ConfidenceBps       int64  `json:"confidenceBps"`
	ExpiresAt           string `json:"expiresAt"`
	Status              string `json:"status"`
	CreatedAt           string `json:"createdAt"`
	Version             int64  `json:"version"`
}
type RiskRootCase struct {
	RootEventID string `json:"rootEventId"`
	Status      string `json:"status"`
	OpenedBy    string `json:"openedBy"`
	UpdatedAt   string `json:"updatedAt"`
	Note        string `json:"note,omitempty"`
}
type RiskAttestationEvent struct {
	Action        string                     `json:"action"`
	AttestationID string                     `json:"attestationId,omitempty"`
	RootEventID   string                     `json:"rootEventId,omitempty"`
	EntityToken   string                     `json:"entityToken,omitempty"`
	Version       int64                      `json:"version,omitempty"`
	Status        string                     `json:"status"`
	EventTime     string                     `json:"eventTime"`
	TxID          string                     `json:"txId"`
	Offset        string                     `json:"offset,omitempty"`
	Attestation   *ConsortiumRiskAttestation `json:"attestation,omitempty"`
	Note          string                     `json:"note,omitempty"`
}

func riskNow(ctx contractapi.TransactionContextInterface) (time.Time, string, error) {
	ts, e := ctx.GetStub().GetTxTimestamp()
	if e != nil {
		return time.Time{}, "", e
	}
	t := ts.AsTime().UTC()
	return t, t.Format(time.RFC3339Nano), nil
}

func effectiveStatus(att ConsortiumRiskAttestation, root RiskRootCase, txTime time.Time) string {
	if root.Status == "CLEARED" {
		return "CLEARED"
	}
	if expires, err := time.Parse(time.RFC3339Nano, att.ExpiresAt); err == nil && txTime.After(expires) {
		return "EXPIRED"
	}
	return att.Status
}
func (c *ConsortiumRiskAttestationContract) putEvent(ctx contractapi.TransactionContextInterface, ev RiskAttestationEvent) error {
	_, at, e := riskNow(ctx)
	if e != nil {
		return e
	}
	ev.EventTime = at
	ev.TxID = ctx.GetStub().GetTxID()
	key, e := ctx.GetStub().CreateCompositeKey("riskAttestationEvent", []string{at, ev.TxID})
	if e != nil {
		return e
	}
	raw, e := json.Marshal(ev)
	if e != nil {
		return e
	}
	return ctx.GetStub().PutState(key, raw)
}

func (c *ConsortiumRiskAttestationContract) PublishAttestation(ctx contractapi.TransactionContextInterface, raw string) (*ConsortiumRiskAttestation, error) {
	var a ConsortiumRiskAttestation
	if e := json.Unmarshal([]byte(raw), &a); e != nil {
		return nil, e
	}
	if a.EntityToken == "" || a.AttestationID == "" || a.RootEventID == "" || a.TaintedAmountPaise <= 0 {
		return nil, fmt.Errorf("entityToken, attestationId, rootEventId, and positive taintedAmountPaise are required")
	}
	org, e := ctx.GetClientIdentity().GetMSPID()
	if e != nil {
		return nil, e
	}
	if a.ReportingBank != "" && a.ReportingBank != org {
		return nil, fmt.Errorf("only the reporting bank may publish")
	}
	a.ReportingBank = org
	now, at, e := riskNow(ctx)
	if e != nil {
		return nil, e
	}
	exp, e := time.Parse(time.RFC3339Nano, a.ExpiresAt)
	if e != nil || !exp.After(now) {
		return nil, fmt.Errorf("expiresAt must be a future RFC3339 timestamp")
	}
	a.CreatedAt = at
	if a.Status == "" {
		a.Status = "ACTIVE"
	}
	if a.Status != "ACTIVE" {
		return nil, fmt.Errorf("new attestation status must be ACTIVE")
	}
	a.Version = 1
	rootKey := "riskroot:" + a.RootEventID
	rr, e := ctx.GetStub().GetState(rootKey)
	if e != nil {
		return nil, e
	}
	if rr == nil {
		root := RiskRootCase{RootEventID: a.RootEventID, Status: "ACTIVE", OpenedBy: org, UpdatedAt: at}
		rr, e = json.Marshal(root)
		if e != nil {
			return nil, e
		}
		if e = ctx.GetStub().PutState(rootKey, rr); e != nil {
			return nil, e
		}
	}
	key := "riskatt:" + a.AttestationID
	old, e := ctx.GetStub().GetState(key)
	if e != nil {
		return nil, e
	}
	if old != nil {
		return nil, fmt.Errorf("attestation already exists")
	}
	encoded, e := json.Marshal(a)
	if e != nil {
		return nil, e
	}
	if e = ctx.GetStub().PutState(key, encoded); e != nil {
		return nil, e
	}
	if e = c.putEvent(ctx, RiskAttestationEvent{Action: "PUBLISHED", AttestationID: a.AttestationID, RootEventID: a.RootEventID, EntityToken: a.EntityToken, Version: a.Version, Status: a.Status, Attestation: &a}); e != nil {
		return nil, e
	}
	return &a, nil
}

func (c *ConsortiumRiskAttestationContract) DisputeAttestation(ctx contractapi.TransactionContextInterface, id, note string) (*ConsortiumRiskAttestation, error) {
	a, e := c.GetAttestation(ctx, id)
	if e != nil {
		return nil, e
	}
	org, e := ctx.GetClientIdentity().GetMSPID()
	if e != nil {
		return nil, e
	}
	if org == "" {
		return nil, fmt.Errorf("bank identity required")
	}
	if a.Status != "ACTIVE" {
		return nil, fmt.Errorf("only an ACTIVE attestation can be disputed")
	}
	a.Status = "DISPUTED"
	a.Version++
	raw, e := json.Marshal(a)
	if e != nil {
		return nil, e
	}
	if e = ctx.GetStub().PutState("riskatt:"+id, raw); e != nil {
		return nil, e
	}
	if e = c.putEvent(ctx, RiskAttestationEvent{Action: "DISPUTED", AttestationID: id, RootEventID: a.RootEventID, EntityToken: a.EntityToken, Version: a.Version, Status: a.Status, Attestation: a, Note: note}); e != nil {
		return nil, e
	}
	return a, nil
}

func (c *ConsortiumRiskAttestationContract) ResolveAttestation(ctx contractapi.TransactionContextInterface, rootID, outcome, note string) (*RiskRootCase, error) {
	if outcome != "CLEARED" && outcome != "ACTIVE" {
		return nil, fmt.Errorf("outcome must be CLEARED or ACTIVE")
	}
	key := "riskroot:" + rootID
	raw, e := ctx.GetStub().GetState(key)
	if e != nil {
		return nil, e
	}
	if raw == nil {
		return nil, fmt.Errorf("root case does not exist")
	}
	var root RiskRootCase
	if e = json.Unmarshal(raw, &root); e != nil {
		return nil, e
	}
	org, e := ctx.GetClientIdentity().GetMSPID()
	if e != nil {
		return nil, e
	}
	if org != root.OpenedBy && org != "GovernanceMSP" {
		return nil, fmt.Errorf("only origin bank or governance may resolve this root")
	}
	_, at, e := riskNow(ctx)
	if e != nil {
		return nil, e
	}
	root.Status = outcome
	root.UpdatedAt = at
	root.Note = note
	raw, e = json.Marshal(root)
	if e != nil {
		return nil, e
	}
	if e = ctx.GetStub().PutState(key, raw); e != nil {
		return nil, e
	}
	if e = c.putEvent(ctx, RiskAttestationEvent{Action: "ROOT_RESOLVED", RootEventID: rootID, Status: outcome, Note: note}); e != nil {
		return nil, e
	}
	return &root, nil
}

func (c *ConsortiumRiskAttestationContract) GetAttestation(ctx contractapi.TransactionContextInterface, id string) (*ConsortiumRiskAttestation, error) {
	raw, e := ctx.GetStub().GetState("riskatt:" + id)
	if e != nil {
		return nil, e
	}
	if raw == nil {
		return nil, nil
	}
	var a ConsortiumRiskAttestation
	if e = json.Unmarshal(raw, &a); e != nil {
		return nil, e
	}
	rootRaw, e := ctx.GetStub().GetState("riskroot:" + a.RootEventID)
	if e != nil {
		return nil, e
	}
	var root RiskRootCase
	if rootRaw != nil {
		_ = json.Unmarshal(rootRaw, &root)
	}
	now, _, e := riskNow(ctx)
	if e != nil {
		return nil, e
	}
	a.Status = effectiveStatus(a, root, now)
	return &a, nil
}
func (c *ConsortiumRiskAttestationContract) ListByToken(ctx contractapi.TransactionContextInterface, token string) ([]*ConsortiumRiskAttestation, error) {
	it, e := ctx.GetStub().GetStateByRange("riskatt:", "riskatt;")
	if e != nil {
		return nil, e
	}
	defer it.Close()
	out := []*ConsortiumRiskAttestation{}
	for it.HasNext() {
		kv, e := it.Next()
		if e != nil {
			return nil, e
		}
		var a ConsortiumRiskAttestation
		if e = json.Unmarshal(kv.Value, &a); e != nil {
			return nil, e
		}
		if token == "" || a.EntityToken == token {
			effective, e := c.GetAttestation(ctx, a.AttestationID)
			if e != nil {
				return nil, e
			}
			out = append(out, effective)
		}
	}
	return out, nil
}
func (c *ConsortiumRiskAttestationContract) ListEventsSince(ctx contractapi.TransactionContextInterface, checkpoint string, limit int) ([]*RiskAttestationEvent, error) {
	if limit <= 0 || limit > 1000 {
		limit = 100
	}
	it, e := ctx.GetStub().GetStateByPartialCompositeKey("riskAttestationEvent", nil)
	if e != nil {
		return nil, e
	}
	defer it.Close()
	out := []*RiskAttestationEvent{}
	started := checkpoint == ""
	for it.HasNext() && len(out) < limit {
		kv, e := it.Next()
		if e != nil {
			return nil, e
		}
		if !started {
			if kv.Key == checkpoint {
				started = true
			}
			continue
		}
		var ev RiskAttestationEvent
		if e = json.Unmarshal(kv.Value, &ev); e != nil {
			return nil, e
		}
		ev.Offset = kv.Key
		out = append(out, &ev)
	}
	return out, nil
}
func parseRiskLimit(s string) int { n, _ := strconv.Atoi(s); return n }
