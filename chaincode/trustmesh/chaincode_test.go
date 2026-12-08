package main

import (
	"crypto/x509"
	"encoding/json"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/hyperledger/fabric-chaincode-go/v2/shim"
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
	"github.com/hyperledger/fabric-protos-go-apiv2/ledger/queryresult"
	"google.golang.org/protobuf/types/known/timestamppb"
)

type memIterator struct {
	items []*queryresult.KV
	idx   int
}

func (m *memIterator) HasNext() bool { return m.idx < len(m.items) }
func (m *memIterator) Next() (*queryresult.KV, error) {
	item := m.items[m.idx]
	m.idx++
	return item, nil
}
func (m *memIterator) Close() error { return nil }

type mockClientID struct{ msp string }

func (m mockClientID) GetID() (string, error)                          { return "admin@" + m.msp, nil }
func (m mockClientID) GetMSPID() (string, error)                       { return m.msp, nil }
func (m mockClientID) GetAttributeValue(string) (string, bool, error)  { return "", false, nil }
func (m mockClientID) AssertAttributeValue(string, string) error       { return nil }
func (m mockClientID) GetX509Certificate() (*x509.Certificate, error)  { return nil, nil }

type mockStub struct {
	shim.ChaincodeStubInterface
	state       map[string][]byte
	privateData map[string]map[string][]byte
	transient   map[string][]byte
	now         time.Time
}

func newMockStub() *mockStub {
	return &mockStub{
		state:       map[string][]byte{},
		privateData: map[string]map[string][]byte{},
		transient:   map[string][]byte{},
		now:         time.Unix(1733680000, 0).UTC(),
	}
}

func (s *mockStub) GetState(key string) ([]byte, error) { return s.state[key], nil }
func (s *mockStub) PutState(key string, val []byte) error {
	cp := make([]byte, len(val))
	copy(cp, val)
	s.state[key] = cp
	return nil
}
func (s *mockStub) GetStateByRange(startKey, endKey string) (shim.StateQueryIteratorInterface, error) {
	keys := []string{}
	for k := range s.state {
		if k >= startKey && (endKey == "" || k < endKey) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	items := make([]*queryresult.KV, 0, len(keys))
	for _, k := range keys {
		items = append(items, &queryresult.KV{Key: k, Value: s.state[k]})
	}
	return &memIterator{items: items}, nil
}
func (s *mockStub) PutPrivateData(collection, key string, val []byte) error {
	if s.privateData[collection] == nil {
		s.privateData[collection] = map[string][]byte{}
	}
	cp := make([]byte, len(val))
	copy(cp, val)
	s.privateData[collection][key] = cp
	return nil
}
func (s *mockStub) GetTransient() (map[string][]byte, error) { return s.transient, nil }
func (s *mockStub) GetTxTimestamp() (*timestamppb.Timestamp, error) {
	return timestamppb.New(s.now), nil
}

func newTestCtx(stub *mockStub, msp string) *contractapi.TransactionContext {
	ctx := &contractapi.TransactionContext{}
	ctx.SetStub(stub)
	ctx.SetClientIdentity(mockClientID{msp: msp})
	return ctx
}

func TestEvaluatePolicyVelocityPrivateAndSettlementLock(t *testing.T) {
	stub := newMockStub()
	ctxOrg1 := newTestCtx(stub, "Org1MSP")
	ctxOrg2 := newTestCtx(stub, "Org2MSP")
	gate := &TransactionGate{}
	reg := &FraudRegistry{}
	aud := &AuditTrail{}

	// 1. Tampered verdict must be rejected on-chain
	tampered, _ := json.Marshal(RiskAttestation{
		TransactionID: "tx_bad", SenderHash: "sha256:s1", ReceiverHash: "sha256:r1",
		AmountPaise: 50000, Verdict: "APPROVE", TVP: 0.1, Behavior: 0.99, Graph: 0.1, Reason: "tampered",
	})
	if _, err := gate.Evaluate(ctxOrg1, string(tampered)); err == nil || !strings.Contains(err.Error(), "deterministic policy") {
		t.Fatalf("expected policy rejection for tampered verdict, got: %v", err)
	}

	// 2. Valid APPROVE with transient evidence writes private KeyDB collection + allows AuthorizeSettlement & ConfirmSettlement
	stub.transient["evidence"] = []byte(`{"deviceHash":"sha256:dev1","simHash":"sha256:sim1","signalsMask":"none"}`)
	good, _ := json.Marshal(RiskAttestation{
		TransactionID: "tx_ok_1", SenderHash: "sha256:senderA", ReceiverHash: "sha256:merch1",
		AmountPaise: 75000, Verdict: "APPROVE", TVP: 0.06, Behavior: 0.05, Graph: 0.05, Reason: "safe",
	})
	res, err := gate.Evaluate(ctxOrg1, string(good))
	if err != nil {
		t.Fatalf("unexpected Evaluate error: %v", err)
	}
	if res.Verdict != "APPROVE" || res.CrossBankVelocity != 1 {
		t.Fatalf("unexpected verdict/velocity: %+v", res)
	}
	if stub.privateData[privateEvidenceCollection]["evidence:tx_ok_1"] == nil {
		t.Fatalf("expected private evidence in KeyDB transient collection")
	}

	// 3. Settlement lock + anti-replay
	authRes, err := gate.AuthorizeSettlement(ctxOrg1, "tx_ok_1", "SETTLE-001")
	if err != nil || authRes.SettlementStatus != "AUTHORIZED" {
		t.Fatalf("expected AUTHORIZED, got %+v, err=%v", authRes, err)
	}
	if _, err := gate.AuthorizeSettlement(ctxOrg1, "tx_ok_1", "SETTLE-001"); err == nil {
		t.Fatalf("expected replay protection error on second AuthorizeSettlement")
	}
	confRes, err := gate.ConfirmSettlement(ctxOrg1, "tx_ok_1", "SETTLE-001", "REQ-99")
	if err != nil || confRes.SettlementStatus != "SUBMITTED" || confRes.SettlementReqID != "REQ-99" {
		t.Fatalf("expected SUBMITTED, got %+v, err=%v", confRes, err)
	}

	// 4. Cross-bank velocity escalation: 4th rapid tx across Org1 & Org2 escalates APPROVE -> HOLD on-chain!
	stub.transient = map[string][]byte{}
	for i, id := range []string{"tx_v2", "tx_v3", "tx_v4"} {
		ctx := ctxOrg1
		if i%2 == 1 {
			ctx = ctxOrg2
		}
		payload, _ := json.Marshal(RiskAttestation{
			TransactionID: id, SenderHash: "sha256:senderA", ReceiverHash: "sha256:merch2",
			AmountPaise: 50000, Verdict: "APPROVE", TVP: 0.1, Behavior: 0.1, Graph: 0.1, Reason: "normal",
		})
		r, err := gate.Evaluate(ctx, string(payload))
		if err != nil {
			t.Fatalf("velocity tx %s failed: %v", id, err)
		}
		if id == "tx_v4" && r.Verdict != "HOLD" {
			t.Fatalf("expected 4th cross-bank tx to escalate to HOLD, got %s", r.Verdict)
		}
	}

	// 5. Rejecting tx_v4 adds merch2 to shared FraudRegistry and lists cleanly
	if _, err := gate.ResolveHold(ctxOrg2, "tx_v4", "BLOCK", "Cross-bank burst rejected"); err != nil {
		t.Fatalf("ResolveHold failed: %v", err)
	}
	entry, err := reg.Check(ctxOrg1, "sha256:merch2")
	if err != nil || entry == nil || entry.ReporterOrg != "Org2MSP" {
		t.Fatalf("expected Org2MSP fraud registry entry visible to Org1, got %+v, err=%v", entry, err)
	}
	allReg, _ := reg.List(ctxOrg1)
	allDec, _ := gate.ListDecisions(ctxOrg1)
	allAud, _ := aud.List(ctxOrg1)
	if len(allReg) != 1 || len(allDec) != 4 || len(allAud) < 6 {
		t.Fatalf("unexpected counts reg=%d dec=%d aud=%d", len(allReg), len(allDec), len(allAud))
	}
}
