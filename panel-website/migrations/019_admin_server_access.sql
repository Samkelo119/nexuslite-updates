CREATE TABLE IF NOT EXISTS admin_server_access (
  admin_user_id CHAR(36) NOT NULL,
  server_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (admin_user_id, server_id),
  CONSTRAINT fk_admin_server_access_admin FOREIGN KEY (admin_user_id) REFERENCES admin_users(user_id) ON DELETE CASCADE,
  CONSTRAINT fk_admin_server_access_server FOREIGN KEY (server_id) REFERENCES vpn_servers(id) ON DELETE CASCADE,
  INDEX idx_admin_server_access_server (server_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Preserve the active server catalogue each existing Admin could see before this restriction.
INSERT IGNORE INTO admin_server_access (admin_user_id, server_id)
SELECT a.user_id, s.id
FROM admin_users a
CROSS JOIN vpn_servers s
WHERE a.role = 'admin' AND s.active = TRUE;
