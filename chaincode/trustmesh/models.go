package main

type RiskAttestation struct {
	TransactionID     string  `json:"transactionId"`
	SenderHash        string  `json:"senderHash"`
	ReceiverHash      string  `json:"receiverHash"`
	AmountPaise       int64   `json:"amountPaise"`
	Verdict           string  `json:"verdict"`
	TVP               float64 `json:"tvp"`
	Behavior          float64 `json:"behavior"`
	Graph             float64 `json:"graph"`
	Reason            string  `json:"reason"`
	IssuerOrg         string  `json:"issuerOrg"`
	CreatedAt         string  `json:"createdAt"`
	CrossBankVelocity int     `json:"crossBankVelocity,omitempty"`
	SettlementID      string  `json:"settlementId,omitempty"`
	SettlementStatus  string  `json:"settlementStatus,omitempty"`
	SettlementReqID   string  `json:"settlementRequestId,omitempty"`
}

type AuditRecord struct {
	ID            string          `json:"id"`
	TransactionID string          `json:"transactionId"`
	Verdict       string          `json:"verdict"`
	Attestation   RiskAttestation `json:"attestation"`
	ActorOrg      string          `json:"actorOrg"`
	CreatedAt     string          `json:"createdAt"`
}

// AccountRiskProfile tracks cross-bank activity for a pseudonymous SHA-256 account hash on DRUNIX StateDB.
type AccountRiskProfile struct {
	AccountHash       string   `json:"accountHash"`
	TotalScreened     int      `json:"totalScreened"`
	TotalFlagged      int      `json:"totalFlagged"`
	RecentTimestamps  []int64  `json:"recentTimestamps"`
	LastOrg           string   `json:"lastOrg"`
	LastVerdict       string   `json:"lastVerdict"`
	LastAmountPaise   int64    `json:"lastAmountPaise"`
	UpdatedAt         string   `json:"updatedAt"`
}

// PrivateEvidence stores confidential device/SIM forensics in DRUNIX's KeyDB-backed Private Data Collection.
type PrivateEvidence struct {
	TransactionID string `json:"transactionId"`
	DeviceHash    string `json:"deviceHash,omitempty"`
	SimHash       string `json:"simHash,omitempty"`
	SignalsMask   string `json:"signalsMask,omitempty"`
	IssuerOrg     string `json:"issuerOrg"`
	RecordedAt    string `json:"recordedAt"`
}
