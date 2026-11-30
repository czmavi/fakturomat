ALTER TABLE expense_payments ADD COLUMN match_type TEXT NOT NULL DEFAULT 'MANUAL'
  CHECK (match_type IN ('AUTO', 'MANUAL'));
