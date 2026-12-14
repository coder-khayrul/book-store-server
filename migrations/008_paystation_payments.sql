ALTER TABLE payments
  ADD COLUMN gateway_invoice_number VARCHAR(80) DEFAULT NULL,
  ADD COLUMN gateway_transaction_id VARCHAR(120) DEFAULT NULL,
  ADD UNIQUE KEY uq_payments_gateway_invoice_number (gateway_invoice_number);
