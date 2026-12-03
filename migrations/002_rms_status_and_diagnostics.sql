-- ============================================================================
--  Migration 002 - vibration statistics, status, and a separate AI table
--  [YAHIA] Purely ADDITIVE. No existing column is dropped, renamed or retyped,
--  so anything already written against migration 001 keeps working unchanged.
--  Run once:  mysql -u root -p predictive_maintenance < migrations/002_*.sql
-- ============================================================================

USE predictive_maintenance;

-- ----------------------------------------------------------------------------
-- 1. The measurements the firmware now actually produces.
--
-- The v1 table stored vibration_x/y/z as INSTANTANEOUS samples. The firmware
-- now reports WINDOW STATISTICS, which is a different quantity with different
-- units of meaning, so it gets its own columns rather than silently changing
-- what the old ones mean. Old rows keep their old semantics; new rows populate
-- both (the legacy columns receive the per-axis RMS).
-- ----------------------------------------------------------------------------
ALTER TABLE sensor_telemetry
  ADD COLUMN vibration_rms  FLOAT NULL COMMENT 'Resultant AC RMS over the window, g (gravity removed)',
  ADD COLUMN vibration_peak FLOAT NULL COMMENT 'Peak deviation magnitude in the window, g',
  ADD COLUMN crest_factor   FLOAT NULL COMMENT 'peak/rms. ~1.4 sinusoidal (unbalance), >4 impacting (bearing)',
  ADD COLUMN rms_x          FLOAT NULL COMMENT 'Per-axis AC RMS, g',
  ADD COLUMN rms_y          FLOAT NULL,
  ADD COLUMN rms_z          FLOAT NULL;

-- ----------------------------------------------------------------------------
-- 2. Measurement provenance.
--
-- [YAHIA] This is the part that makes the dashboard defensible. A reading is
-- only trustworthy if we know how it was produced. If the node's achieved
-- sample rate collapses (I2C degradation, EMI from the motor, thermal
-- throttling) the RMS is still a number - just a meaningless one. Storing the
-- rate lets the dashboard mark such readings as degraded instead of plotting
-- them as fact.
--
-- is_simulated exists so a screenshot taken during a simulator run can never
-- be presented as hardware data, in the report or anywhere else.
-- ----------------------------------------------------------------------------
ALTER TABLE sensor_telemetry
  ADD COLUMN sample_count   INT   NULL COMMENT 'Samples aggregated into this reading',
  ADD COLUMN sample_rate_hz FLOAT NULL COMMENT 'Sample rate the node ACHIEVED, not the one requested',
  ADD COLUMN window_ms      INT   NULL COMMENT 'Aggregation window length, ms',
  ADD COLUMN schema_version TINYINT NOT NULL DEFAULT 1 COMMENT '1=legacy instantaneous, 2=windowed statistics',
  ADD COLUMN is_simulated   TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = produced by simulator.js, not hardware';

-- ----------------------------------------------------------------------------
-- 3. Status, computed by the backend's deterministic threshold engine.
--
-- [YAHIA] Deliberately NOT produced by the LLM. The status is what drives
-- alerting and the dashboard colour, so it must be reproducible, instant, and
-- explainable from a rule you can print. The LLM writes prose ABOUT the
-- status; it does not decide it. (See lib/status.js.)
-- ----------------------------------------------------------------------------
ALTER TABLE sensor_telemetry
  ADD COLUMN status VARCHAR(16) NULL COMMENT 'NORMAL | WARNING | CRITICAL, from lib/status.js',
  ADD COLUMN status_reason VARCHAR(120) NULL COMMENT 'Which rule fired, in words';

-- ----------------------------------------------------------------------------
-- 4. The index the dashboard cannot work without.
--
-- Every history query is "latest N readings for device D in time range T".
-- Without this index that is a full table scan, and the table grows by 86,400
-- rows per device per day at 1 Hz. On demo day, with a few days of logged
-- data, an unindexed query is the thing that makes the dashboard feel broken.
-- ----------------------------------------------------------------------------
ALTER TABLE sensor_telemetry
  ADD INDEX idx_device_time (device_id, timestamp);

-- ----------------------------------------------------------------------------
-- 5. AI diagnoses move to their own table.
--
-- [YAHIA] v1 stored the full LLM response in an `ai_diagnosis` TEXT column on
-- the telemetry row itself. Two problems with that:
--
--   (a) It bloats the hot time-series table. Every `SELECT *` for the chart
--       drags kilobytes of prose across the wire per row, for data the chart
--       does not use.
--   (b) It models the relationship wrongly. A diagnosis is not a property of
--       one reading - it is an assessment of a PERIOD, triggered once when a
--       fault appears, and it should survive independently of the individual
--       row that happened to cross the threshold.
--
-- The old column is left in place (not dropped) so nothing breaks; new writes
-- go here. The project PDF's own schema had these as separate tables too.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_diagnostics (
  id             INT AUTO_INCREMENT PRIMARY KEY,
  device_id      VARCHAR(50) NOT NULL,
  triggered_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

  -- The measurement snapshot the diagnosis was made from, denormalised on
  -- purpose: the report must show WHAT the AI was looking at, and it must stay
  -- readable even if the telemetry rows are later pruned.
  vibration_rms  FLOAT NULL,
  vibration_peak FLOAT NULL,
  crest_factor   FLOAT NULL,
  status         VARCHAR(16) NULL,
  status_reason  VARCHAR(120) NULL,

  provider       VARCHAR(24) NOT NULL DEFAULT 'stub' COMMENT 'grok | gemini | stub',
  model          VARCHAR(64) NULL,
  trigger_source VARCHAR(16) NOT NULL DEFAULT 'auto' COMMENT 'auto | manual',

  -- Structured verdict fields, parsed out of the model response so the UI can
  -- render them properly instead of dumping a wall of text.
  severity       VARCHAR(16) NULL,
  probable_cause TEXT NULL,
  action_plan    TEXT NULL,
  raw_response   MEDIUMTEXT NULL,

  latency_ms     INT NULL,
  error          VARCHAR(255) NULL COMMENT 'Set when the provider call failed',

  INDEX idx_device_time (device_id, triggered_at)
);
