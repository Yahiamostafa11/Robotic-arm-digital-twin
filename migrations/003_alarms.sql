-- ============================================================================
--  Migration 003 - latching alarms, plus one honesty backfill
--  [YAHIA] Additive. Applied automatically on boot; kept here as the
--  reviewable definition. Run manually with:
--    mysql -u root -p predictive_maintenance < migrations/003_alarms.sql
-- ============================================================================

USE predictive_maintenance;

-- ----------------------------------------------------------------------------
-- 1. Alarms.
--
-- Distinct from sensor_telemetry.status, which is a continuous property of the
-- machine. An alarm is a latched EVENT with a human in the loop: it is raised
-- once, it survives the condition clearing, and it is only retired when
-- somebody acknowledges it. See the long comment in lib/alarms.js.
--
-- The two timestamps that matter are independent:
--   acked_at    a human saw it
--   cleared_at  the machine recovered
-- Either can happen without the other, and "cleared but never acknowledged"
-- is the row you most want to find the next morning.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS alarms (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  device_id     VARCHAR(50) NOT NULL,
  severity      VARCHAR(16) NOT NULL COMMENT 'WARNING | CRITICAL',
  reason        VARCHAR(200) NOT NULL COMMENT 'The rule that fired, in words',

  raised_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  escalated_at  DATETIME NULL COMMENT 'Set when an existing alarm got worse',
  acked_at      DATETIME NULL COMMENT 'A human accepted it',
  acked_by      VARCHAR(50) NULL,
  cleared_at    DATETIME NULL COMMENT 'The condition returned to normal',

  -- Snapshot of what tripped it, denormalised on purpose so an alarm stays
  -- readable after the telemetry behind it has been pruned.
  vibration_rms  FLOAT NULL,
  vibration_peak FLOAT NULL,
  crest_factor   FLOAT NULL,
  is_simulated   TINYINT(1) NOT NULL DEFAULT 0,

  INDEX idx_device_raised (device_id, raised_at),
  INDEX idx_open (acked_at, cleared_at)
);

-- ----------------------------------------------------------------------------
-- 2. Backfill: mark the existing history as simulated.
--
-- [YAHIA] All 2,011 rows currently in sensor_telemetry were published by
-- device_id 'ESP32S3_Motor_Sim' - they came from the simulator, not from an
-- ESP32. The v1 schema had no way to say so, so they sit in the table
-- indistinguishable from hardware measurements.
--
-- That matters beyond tidiness: if anyone charts this history or screenshots
-- it for the report, simulated data gets presented as measured data. Marking
-- it is a one-line fix and it is the difference between a dataset you can
-- defend and one you cannot.
--
-- Matches on the device naming convention only, so it can never mislabel a
-- genuine hardware node.
-- ----------------------------------------------------------------------------
UPDATE sensor_telemetry
   SET is_simulated = 1
 WHERE is_simulated = 0
   AND (device_id LIKE '%_Sim' OR device_id LIKE '%_SIM' OR device_id LIKE 'SIM_%');

-- ----------------------------------------------------------------------------
-- 3. Note on the tables this migration deliberately does NOT touch.
--
-- The database currently holds FOUR overlapping telemetry tables:
--
--   sensor_telemetry    2011 rows  <- the live one; everything here targets it
--   telemetry_logs        22 rows     different column shape, abandoned
--   telemetry              0 rows     never used
--   diagnostic_reports     5 rows     AI reports, FK -> telemetry_logs
--
-- Two problems worth deciding as a team rather than silently:
--
--   (a) diagnostic_reports.telemetry_id references telemetry_logs, NOT
--       sensor_telemetry. The AI reports are keyed to a table that holds 22
--       rows while the real data lives in a table holding 2011. The reports
--       cite vibration figures (3.8 g) that do not appear in sensor_telemetry
--       at all, whose maximum is 2.5 g.
--   (b) Three telemetry tables means three answers to "what did the machine do
--       on Tuesday", and no way to tell which is right.
--
-- Nothing is dropped here - that is the team's call and it destroys data. The
-- new ai_diagnostics table (migration 002) supersedes diagnostic_reports and
-- keys correctly to device_id + timestamp rather than to a foreign table.
-- ----------------------------------------------------------------------------
