-- Store exact configured TWEAKS duration. Existing records retain their former day-based duration.
ALTER TABLE free_plugs
  ADD COLUMN duration_seconds BIGINT UNSIGNED NULL AFTER days;

UPDATE free_plugs SET duration_seconds = CAST(days AS UNSIGNED) * 86400 WHERE duration_seconds IS NULL;

ALTER TABLE free_plugs
  MODIFY COLUMN duration_seconds BIGINT UNSIGNED NOT NULL;
