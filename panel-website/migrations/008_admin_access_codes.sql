ALTER TABLE panel_credentials ADD COLUMN access_code_hash CHAR(64) NULL;
CREATE UNIQUE INDEX uq_panel_credentials_access_code_hash ON panel_credentials (access_code_hash);
