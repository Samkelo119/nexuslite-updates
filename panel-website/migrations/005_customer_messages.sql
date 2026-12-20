CREATE TABLE IF NOT EXISTS customer_messages (
  id CHAR(36) NOT NULL PRIMARY KEY,
  customer_id CHAR(36) NOT NULL,
  sender_user_id CHAR(36) NOT NULL,
  sender_role VARCHAR(16) NOT NULL,
  message_text VARCHAR(1000) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  read_at DATETIME(3) NULL,
  CONSTRAINT fk_customer_messages_customer FOREIGN KEY (customer_id) REFERENCES vpn_customers(id) ON DELETE CASCADE,
  INDEX idx_customer_messages_inbox (customer_id, created_at),
  INDEX idx_customer_messages_unread (customer_id, read_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
