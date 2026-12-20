-- Owner-configured global policies. Customer limits aggregate each customer's
-- customer_server ledger rows and TWEAKS limits aggregate the shared free_plug scope.
CREATE TABLE IF NOT EXISTS manager_period_limits (
  setting_id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  customer_daily_limit_bytes DECIMAL(30,0) UNSIGNED NULL,
  customer_weekly_limit_bytes DECIMAL(30,0) UNSIGNED NULL,
  customer_monthly_limit_bytes DECIMAL(30,0) UNSIGNED NULL,
  tweaks_daily_limit_bytes DECIMAL(30,0) UNSIGNED NULL,
  tweaks_weekly_limit_bytes DECIMAL(30,0) UNSIGNED NULL,
  tweaks_monthly_limit_bytes DECIMAL(30,0) UNSIGNED NULL,
  updated_by_user_id CHAR(36) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_manager_period_limits_updated_by FOREIGN KEY (updated_by_user_id) REFERENCES app_users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO manager_period_limits (setting_id) VALUES (1);
