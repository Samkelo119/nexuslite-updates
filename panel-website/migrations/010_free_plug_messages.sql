CREATE TABLE IF NOT EXISTS free_plug_messages (
  id CHAR(36) NOT NULL PRIMARY KEY,
  sender_user_id CHAR(36) NOT NULL,
  sender_role VARCHAR(16) NOT NULL,
  message_text VARCHAR(1000) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_free_plug_messages_sender FOREIGN KEY (sender_user_id) REFERENCES app_users(id) ON DELETE RESTRICT,
  INDEX idx_free_plug_messages_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
