-- ============================================================================
--  Migration 004 - arm/sensor rig telemetry
--  [YAHIA] Additive. Applied automatically on boot (see database.js); kept
--  here as the reviewable definition. Run manually with:
--    mysql -u root -p predictive_maintenance < migrations/004_arm_telemetry.sql
--
--  A SEPARATE table from sensor_telemetry, not new columns bolted onto it.
--  This is a different asset class (STM32 + ESP32-S3 rig: 3 servos, ACS712,
--  DC voltage sensor, DS18B20, MAX9814, MPU6050) with a different shape, on
--  its own MQTT topic (factory/arm/telemetry). See ARM_INTEGRATION.md.
-- ============================================================================

USE predictive_maintenance;

CREATE TABLE IF NOT EXISTS arm_telemetry (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  device_id       VARCHAR(50) NOT NULL,
  timestamp       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

  -- MPU6050 on the rig - same shape as the motor node's vibration fields on
  -- purpose, so the existing chart components and status rules generalize.
  vibration_rms   FLOAT NULL,
  vibration_peak  FLOAT NULL,
  crest_factor    FLOAT NULL,
  rms_x           FLOAT NULL,
  rms_y           FLOAT NULL,
  rms_z           FLOAT NULL,
  sample_count    INT NULL,
  sample_rate_hz  FLOAT NULL,
  window_ms       INT NULL,

  -- The electrical diagnostic channel: ACS712 + resistor-divider voltage
  -- sense. "prevent any over or less current and voltage" - both directions
  -- matter, see lib/status.js.
  current_a       FLOAT NULL COMMENT 'ACS712, amps',
  bus_voltage_v   FLOAT NULL COMMENT 'DC voltage sensor 0-25V module',

  -- Real sensors, honestly named - contrast with the motor node's
  -- imu_temp_c, which is the accelerometer die temperature, not a surface
  -- reading. This rig actually has a DS18B20 and a MAX9814.
  surface_temp_c  FLOAT NULL COMMENT 'DS18B20, real surface temperature',
  acoustic_level  FLOAT NULL COMMENT 'MAX9814 envelope level, 0..1, uncalibrated',

  -- Commanded servo angles. The rig is open-loop (no position feedback), so
  -- this is a commanded-angle echo, not sensed truth - see ARM_INTEGRATION.md
  -- section 7 for why that distinction matters for the digital-twin mirror.
  servo_base_deg    FLOAT NULL,
  servo_pitch_deg   FLOAT NULL,
  servo_gripper_deg FLOAT NULL,

  schema_version  TINYINT NOT NULL DEFAULT 1,
  is_simulated    TINYINT(1) NOT NULL DEFAULT 0,
  status          VARCHAR(16) NULL COMMENT 'NORMAL | WARNING | CRITICAL, from lib/status.js',
  status_reason   VARCHAR(120) NULL,

  INDEX idx_device_time (device_id, timestamp)
);
