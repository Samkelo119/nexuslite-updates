ALTER TABLE free_plugs
  MODIFY COLUMN data_limit_gb DECIMAL(20,9) UNSIGNED NOT NULL;

CREATE TABLE IF NOT EXISTS free_plug_servers (
  free_plug_id CHAR(36) NOT NULL,
  server_id CHAR(36) NOT NULL,
  display_order INT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (free_plug_id, server_id),
  UNIQUE KEY uq_free_plug_servers_order (free_plug_id, display_order),
  CONSTRAINT fk_free_plug_servers_plug FOREIGN KEY (free_plug_id) REFERENCES free_plugs(id) ON DELETE CASCADE,
  CONSTRAINT fk_free_plug_servers_server FOREIGN KEY (server_id) REFERENCES vpn_servers(id) ON DELETE RESTRICT,
  INDEX idx_free_plug_servers_server (server_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO free_plug_servers (free_plug_id, server_id, display_order)
SELECT id, server_id, 0 FROM free_plugs;
