CREATE TABLE IF NOT EXISTS free_plugs (
  id CHAR(36) NOT NULL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  server_id CHAR(36) NOT NULL,
  days INT UNSIGNED NOT NULL,
  data_limit_gb DECIMAL(12,2) UNSIGNED NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_user_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT uq_free_plugs_name UNIQUE (name),
  CONSTRAINT fk_free_plugs_server FOREIGN KEY (server_id) REFERENCES vpn_servers(id) ON DELETE RESTRICT,
  CONSTRAINT fk_free_plugs_creator FOREIGN KEY (created_by_user_id) REFERENCES app_users(id) ON DELETE RESTRICT,
  INDEX idx_free_plugs_active (active, server_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
