CREATE TABLE IF NOT EXISTS panel_credentials (
  user_id CHAR(36) NOT NULL PRIMARY KEY,
  username VARCHAR(64) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_user_id CHAR(36) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT uq_panel_credentials_username UNIQUE (username),
  CONSTRAINT fk_panel_credentials_user FOREIGN KEY (user_id) REFERENCES app_users(id) ON DELETE CASCADE,
  CONSTRAINT fk_panel_credentials_creator FOREIGN KEY (created_by_user_id) REFERENCES app_users(id) ON DELETE SET NULL,
  INDEX idx_panel_credentials_active (active, username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE vpn_servers ADD COLUMN configuration_ciphertext TEXT NULL;
