CREATE TABLE IF NOT EXISTS trustmesh_events (
  event_date DATE NOT NULL, event_timestamp TIMESTAMPTZ NOT NULL, ledger_seq BIGINT NOT NULL,
  event_id TEXT NOT NULL, transaction_id TEXT NOT NULL, institution_id TEXT NOT NULL,
  rail TEXT NOT NULL, source_account_token TEXT NOT NULL, destination_account_token TEXT NOT NULL,
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0), status TEXT NOT NULL, parent_tx_id TEXT,
  PRIMARY KEY (event_date, event_timestamp, ledger_seq, event_id)
) PARTITION BY RANGE (event_date);
CREATE TABLE IF NOT EXISTS trustmesh_events_default PARTITION OF trustmesh_events DEFAULT;
CREATE INDEX IF NOT EXISTS trustmesh_events_source_time ON trustmesh_events(source_account_token, event_timestamp DESC, ledger_seq DESC);
CREATE INDEX IF NOT EXISTS trustmesh_events_destination_time ON trustmesh_events(destination_account_token, event_timestamp DESC, ledger_seq DESC);
