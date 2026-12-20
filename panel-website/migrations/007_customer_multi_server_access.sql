CREATE TABLE IF NOT EXISTS customer_server_access (
  customer_id CHAR(36) NOT NULL,
  server_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (customer_id, server_id),
  CONSTRAINT fk_customer_server_access_customer FOREIGN KEY (customer_id) REFERENCES vpn_customers(id) ON DELETE CASCADE,
  CONSTRAINT fk_customer_server_access_server FOREIGN KEY (server_id) REFERENCES vpn_servers(id) ON DELETE CASCADE,
  INDEX idx_customer_server_access_server (server_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO customer_server_access (customer_id, server_id)
SELECT id, server_id FROM vpn_customers WHERE server_id IS NOT NULL;
