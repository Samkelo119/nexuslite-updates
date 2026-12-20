CREATE TABLE IF NOT EXISTS banned_devices (
  device_id CHAR(36) NOT NULL,
  banned_by_user_id CHAR(36) NOT NULL,
  reason VARCHAR(500) NOT NULL DEFAULT '',
  banned_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (device_id),
  INDEX idx_banned_devices_banned_by (banned_by_user_id),
  CONSTRAINT fk_banned_devices_actor FOREIGN KEY (banned_by_user_id) REFERENCES app_users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
