package main

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

type FraudRegistry struct{ contractapi.Contract }

type RegistryEntry struct {
	AccountHash string `json:"accountHash"`
	Reason      string `json:"reason"`
	ReporterOrg string `json:"reporterOrg"`
	CreatedAt   string `json:"createdAt"`
	ExpiresAt   string `json:"expiresAt,omitempty"`
	Status      string `json:"status,omitempty"`
}

func (c *FraudRegistry) Register(ctx contractapi.TransactionContextInterface, accountHash, reason string) error {
	if accountHash == "" || reason == "" {
		return fmt.Errorf("account hash and reason are required")
	}
	txTime, err := ctx.GetStub().GetTxTimestamp()
	if err != nil {
		return err
	}
	reporterOrg, err := ctx.GetClientIdentity().GetMSPID()
	if err != nil {
		return err
	}
	entry := RegistryEntry{
		AccountHash: accountHash, Reason: reason, ReporterOrg: reporterOrg,
		CreatedAt: txTime.AsTime().UTC().Format("2006-01-02T15:04:05.999999999Z07:00"),
		ExpiresAt: txTime.AsTime().UTC().Add(7 * 24 * time.Hour).Format(time.RFC3339Nano), Status: "ACTIVE",
	}
	encoded, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	return ctx.GetStub().PutState("registry:"+accountHash, encoded)
}

func (c *FraudRegistry) Check(ctx contractapi.TransactionContextInterface, accountHash string) (*RegistryEntry, error) {
	raw, err := ctx.GetStub().GetState("registry:" + accountHash)
	if err != nil {
		return nil, err
	}
	if raw == nil {
		return nil, nil
	}
	var entry RegistryEntry
	if err := json.Unmarshal(raw, &entry); err != nil {
		return nil, err
	}
	txTime, err := ctx.GetStub().GetTxTimestamp()
	if err != nil {
		return nil, err
	}
	expires, parseErr := time.Parse(time.RFC3339Nano, entry.ExpiresAt)
	if entry.Status != "ACTIVE" || parseErr != nil || !txTime.AsTime().Before(expires) {
		return nil, nil
	}
	return &entry, nil
}

func (c *FraudRegistry) List(ctx contractapi.TransactionContextInterface) ([]*RegistryEntry, error) {
	iter, err := ctx.GetStub().GetStateByRange("registry:", "registry:~")
	if err != nil {
		return nil, err
	}
	defer iter.Close()
	entries := []*RegistryEntry{}
	for iter.HasNext() {
		item, err := iter.Next()
		if err != nil {
			return nil, err
		}
		var entry RegistryEntry
		if err := json.Unmarshal(item.Value, &entry); err == nil {
			entries = append(entries, &entry)
		}
	}
	return entries, nil
}
