package main

import (
	"testing"
	"time"
)

func TestEffectiveStatusUsesTransactionTimeAndRootResolution(t *testing.T) {
	expires := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	att := ConsortiumRiskAttestation{Status: "ACTIVE", ExpiresAt: expires.Format(time.RFC3339Nano)}
	root := RiskRootCase{Status: "ACTIVE"}
	if got := effectiveStatus(att, root, expires.Add(-time.Second)); got != "ACTIVE" {
		t.Fatalf("before expiry: got %s", got)
	}
	if got := effectiveStatus(att, root, expires.Add(time.Second)); got != "EXPIRED" {
		t.Fatalf("after expiry: got %s", got)
	}
	root.Status = "CLEARED"
	if got := effectiveStatus(att, root, expires.Add(time.Second)); got != "CLEARED" {
		t.Fatalf("cleared root must take precedence: got %s", got)
	}
	att.Status = "DISPUTED"
	root.Status = "ACTIVE"
	if got := effectiveStatus(att, root, expires.Add(-time.Second)); got != "DISPUTED" {
		t.Fatalf("dispute should remain visible: got %s", got)
	}
}
