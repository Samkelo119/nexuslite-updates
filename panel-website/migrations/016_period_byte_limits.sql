-- Additive period-cap schema. The migration runner skips duplicate columns/indexes
-- only for this migration so partially provisioned databases can finish safely.
ALTER TABLE vpn_servers ADD COLUMN daily_limit_bytes DECIMAL(30,0) UNSIGNED NULL;
ALTER TABLE vpn_servers ADD COLUMN weekly_limit_bytes DECIMAL(30,0) UNSIGNED NULL;
ALTER TABLE vpn_servers ADD COLUMN monthly_limit_bytes DECIMAL(30,0) UNSIGNED NULL;

ALTER TABLE free_plugs ADD COLUMN daily_limit_bytes DECIMAL(30,0) UNSIGNED NULL;
ALTER TABLE free_plugs ADD COLUMN weekly_limit_bytes DECIMAL(30,0) UNSIGNED NULL;
ALTER TABLE free_plugs ADD COLUMN monthly_limit_bytes DECIMAL(30,0) UNSIGNED NULL;

ALTER TABLE customer_usage_sessions ADD COLUMN server_id CHAR(36) NULL;
ALTER TABLE customer_usage_sessions ADD INDEX idx_customer_usage_sessions_server (customer_id, server_id);

-- Customer usage is keyed by both customer and server. Fixed non-null key parts
-- avoid MySQL's multiple-NULL uniqueness behavior for the shared TWEAKS scope.
CREATE TABLE IF NOT EXISTS period_usage_totals (
  scope_type ENUM('customer_server','free_plug') NOT NULL,
  customer_id CHAR(36) NOT NULL DEFAULT '',
  server_id CHAR(36) NOT NULL DEFAULT '',
  scope_id CHAR(36) NOT NULL DEFAULT '',
  period_type ENUM('daily','weekly','monthly') NOT NULL,
  period_start DATE NOT NULL,
  download_bytes DECIMAL(30,0) UNSIGNED NOT NULL DEFAULT 0,
  upload_bytes DECIMAL(30,0) UNSIGNED NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (scope_type, customer_id, server_id, scope_id, period_type, period_start),
  INDEX idx_period_usage_start (period_type, period_start)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
