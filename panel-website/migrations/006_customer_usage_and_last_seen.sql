ALTER TABLE vpn_customers
  ADD COLUMN last_seen_at DATETIME(3) NULL;

CREATE TABLE IF NOT EXISTS customer_usage_sessions (
  session_id CHAR(36) NOT NULL PRIMARY KEY,
  customer_id CHAR(36) NOT NULL,
  download_bytes DECIMAL(30, 0) UNSIGNED NOT NULL DEFAULT 0,
  upload_bytes DECIMAL(30, 0) UNSIGNED NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_customer_usage_sessions_customer FOREIGN KEY (customer_id) REFERENCES vpn_customers(id) ON DELETE CASCADE,
  INDEX idx_customer_usage_sessions_customer (customer_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
