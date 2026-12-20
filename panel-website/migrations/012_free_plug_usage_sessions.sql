CREATE TABLE IF NOT EXISTS free_plug_usage_sessions (
  free_plug_id CHAR(36) NOT NULL,
  usage_session_id CHAR(36) NOT NULL,
  download_bytes DECIMAL(30, 0) UNSIGNED NOT NULL DEFAULT 0,
  upload_bytes DECIMAL(30, 0) UNSIGNED NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (free_plug_id, usage_session_id),
  CONSTRAINT fk_free_plug_usage_sessions_plug FOREIGN KEY (free_plug_id) REFERENCES free_plugs(id) ON DELETE CASCADE,
  INDEX idx_free_plug_usage_sessions_plug (free_plug_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
