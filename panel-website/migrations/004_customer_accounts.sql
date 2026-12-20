ALTER TABLE vpn_customers MODIFY COLUMN device_id CHAR(36) NULL;
ALTER TABLE vpn_customers ADD COLUMN note VARCHAR(1000) NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS customer_credentials (
  customer_id CHAR(36) NOT NULL PRIMARY KEY,
  username VARCHAR(64) NOT NULL UNIQUE,
  password_hash VARCHAR(256) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_customer_credentials_customer FOREIGN KEY (customer_id) REFERENCES vpn_customers(id) ON DELETE CASCADE,
  INDEX idx_customer_credentials_active (active, username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS customer_sessions (
  id CHAR(36) NOT NULL PRIMARY KEY,
  customer_id CHAR(36) NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_seen_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_customer_sessions_customer FOREIGN KEY (customer_id) REFERENCES vpn_customers(id) ON DELETE CASCADE,
  INDEX idx_customer_sessions_expiry (expires_at),
  INDEX idx_customer_sessions_customer (customer_id, expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
