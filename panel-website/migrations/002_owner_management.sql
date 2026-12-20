CREATE TABLE IF NOT EXISTS vpn_servers (
  id CHAR(36) NOT NULL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  protocol VARCHAR(16) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_user_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT uq_vpn_servers_name UNIQUE (name),
  CONSTRAINT fk_vpn_servers_creator FOREIGN KEY (created_by_user_id) REFERENCES app_users(id) ON DELETE RESTRICT,
  INDEX idx_vpn_servers_active (active, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS vpn_customers (
  id CHAR(36) NOT NULL PRIMARY KEY,
  name VARCHAR(191) NOT NULL,
  device_id CHAR(36) NOT NULL,
  server_id CHAR(36) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  data_limit_bytes BIGINT UNSIGNED NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_user_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT uq_vpn_customers_device UNIQUE (device_id),
  CONSTRAINT fk_vpn_customers_server FOREIGN KEY (server_id) REFERENCES vpn_servers(id) ON DELETE RESTRICT,
  CONSTRAINT fk_vpn_customers_creator FOREIGN KEY (created_by_user_id) REFERENCES app_users(id) ON DELETE RESTRICT,
  INDEX idx_vpn_customers_expiry (active, expires_at),
  INDEX idx_vpn_customers_server (server_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS admin_invites (
  id CHAR(36) NOT NULL PRIMARY KEY,
  email VARCHAR(320) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_user_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT uq_admin_invites_email UNIQUE (email),
  CONSTRAINT fk_admin_invites_creator FOREIGN KEY (created_by_user_id) REFERENCES app_users(id) ON DELETE RESTRICT,
  INDEX idx_admin_invites_active (active, email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
