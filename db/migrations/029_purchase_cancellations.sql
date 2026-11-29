-- Preserve the original purchase and record a single cancellation/refund.
CREATE TABLE IF NOT EXISTS purchase_cancellations (
  purchase_id INT PRIMARY KEY,
  refunded_points INT NOT NULL,
  cancelled_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (purchase_id) REFERENCES purchases(id),
  CHECK (refunded_points >= 0)
);
