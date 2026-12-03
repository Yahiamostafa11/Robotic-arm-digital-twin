/**
 * database.js
 * ----------------------------------------------------------------------------
 * [YAHIA] Extended from Oday's original. The pool config is unchanged; what is
 * added is a self-applying, idempotent schema migration.
 *
 * WHY SELF-MIGRATING
 * migrations/002_*.sql exists and is the canonical, reviewable definition of
 * the change. But requiring every team member to remember to run it by hand
 * before starting the server is a guaranteed source of "it works on my
 * machine" - someone starts the backend, the INSERT fails on an unknown
 * column, and they lose an evening to it. This applies the same change on
 * boot, checking information_schema first so it is safe to run any number of
 * times against any state of the database.
 *
 * It is also non-destructive by construction: it only ever ADDs columns,
 * indexes and tables. Nothing here can drop or retype anything, so it cannot
 * damage data another team member has already collected.
 */

require('dotenv').config();
const mysql = require('mysql2/promise');

const DB_NAME = process.env.MYSQL_DATABASE || process.env.DB_NAME || 'predictive_maintenance';

const pool = mysql.createPool({
    host: process.env.MYSQL_HOST || process.env.DB_HOST || 'localhost',
    user: process.env.MYSQL_USER || process.env.DB_USER || 'root',
    password: process.env.MYSQL_PASSWORD || process.env.DB_PASS || process.env.DB_PASSWORD || '',
    database: DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    // [YAHIA] Without this, mysql2 returns DECIMAL/BIGINT as strings and the
    // dashboard silently receives "0.083" where it expects 0.083 - which then
    // sorts and plots as text. Cheap to set, painful to debug later.
    decimalNumbers: true,
});

const BASE_TABLE = `
CREATE TABLE IF NOT EXISTS sensor_telemetry (
    id INT AUTO_INCREMENT PRIMARY KEY,
    device_id VARCHAR(50) NOT NULL,
    vibration_x FLOAT,
    vibration_y FLOAT,
    vibration_z FLOAT,
    temperature FLOAT,
    current FLOAT,
    sound_level FLOAT,
    anomaly_detected TINYINT(1) DEFAULT 0,
    ai_diagnosis TEXT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
);`;

// [YAHIA] Migration 002, expressed so it can be applied conditionally.
// Keep this list in sync with migrations/002_rms_status_and_diagnostics.sql.
const ADDED_COLUMNS = [
    ['vibration_rms',  "FLOAT NULL COMMENT 'Resultant AC RMS over the window, g (gravity removed)'"],
    ['vibration_peak', "FLOAT NULL COMMENT 'Peak deviation magnitude in the window, g'"],
    ['crest_factor',   "FLOAT NULL COMMENT 'peak/rms. ~1.4 sinusoidal, >4 impacting'"],
    ['rms_x',          'FLOAT NULL'],
    ['rms_y',          'FLOAT NULL'],
    ['rms_z',          'FLOAT NULL'],
    ['sample_count',   "INT NULL COMMENT 'Samples aggregated into this reading'"],
    ['sample_rate_hz', "FLOAT NULL COMMENT 'Rate the node ACHIEVED, not the one requested'"],
    ['window_ms',      'INT NULL'],
    ['schema_version', "TINYINT NOT NULL DEFAULT 1 COMMENT '1=legacy sample, 2=windowed statistics'"],
    ['is_simulated',   "TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = simulator.js, not hardware'"],
    ['status',         "VARCHAR(16) NULL COMMENT 'NORMAL | WARNING | CRITICAL, from lib/status.js'"],
    ['status_reason',  "VARCHAR(120) NULL COMMENT 'Which rule fired, in words'"],
];

const AI_TABLE = `
CREATE TABLE IF NOT EXISTS ai_diagnostics (
  id             INT AUTO_INCREMENT PRIMARY KEY,
  device_id      VARCHAR(50) NOT NULL,
  triggered_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  vibration_rms  FLOAT NULL,
  vibration_peak FLOAT NULL,
  crest_factor   FLOAT NULL,
  status         VARCHAR(16) NULL,
  status_reason  VARCHAR(120) NULL,
  provider       VARCHAR(24) NOT NULL DEFAULT 'stub',
  model          VARCHAR(64) NULL,
  trigger_source VARCHAR(16) NOT NULL DEFAULT 'auto',
  severity       VARCHAR(16) NULL,
  probable_cause TEXT NULL,
  action_plan    TEXT NULL,
  raw_response   MEDIUMTEXT NULL,
  latency_ms     INT NULL,
  error          VARCHAR(255) NULL,
  INDEX idx_device_time (device_id, triggered_at)
);`;

async function existingColumns(conn, table) {
    const [rows] = await conn.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [table]);
    return new Set(rows.map((r) => r.COLUMN_NAME));
}

async function hasIndex(conn, table, indexName) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
        [table, indexName]);
    return rows.length > 0;
}

// [YAHIA] Arm/sensor rig telemetry - see migrations/004_arm_telemetry.sql for
// the reviewable definition and why this is a separate table, not columns
// bolted onto sensor_telemetry.
const ARM_TABLE = `
CREATE TABLE IF NOT EXISTS arm_telemetry (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  device_id       VARCHAR(50) NOT NULL,
  timestamp       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  vibration_rms   FLOAT NULL,
  vibration_peak  FLOAT NULL,
  crest_factor    FLOAT NULL,
  rms_x           FLOAT NULL,
  rms_y           FLOAT NULL,
  rms_z           FLOAT NULL,
  sample_count    INT NULL,
  sample_rate_hz  FLOAT NULL,
  window_ms       INT NULL,
  current_a       FLOAT NULL COMMENT 'ACS712, amps',
  bus_voltage_v   FLOAT NULL COMMENT 'DC voltage sensor 0-25V module',
  surface_temp_c  FLOAT NULL COMMENT 'DS18B20, real surface temperature',
  acoustic_level  FLOAT NULL COMMENT 'MAX9814 envelope level, 0..1, uncalibrated',
  servo_base_deg    FLOAT NULL,
  servo_pitch_deg   FLOAT NULL,
  servo_gripper_deg FLOAT NULL,
  schema_version  TINYINT NOT NULL DEFAULT 1,
  is_simulated    TINYINT(1) NOT NULL DEFAULT 0,
  status          VARCHAR(16) NULL,
  status_reason   VARCHAR(120) NULL,
  INDEX idx_device_time (device_id, timestamp)
);`;

const ALARMS_TABLE = `
CREATE TABLE IF NOT EXISTS alarms (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  device_id     VARCHAR(50) NOT NULL,
  severity      VARCHAR(16) NOT NULL,
  reason        VARCHAR(200) NOT NULL,
  raised_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  escalated_at  DATETIME NULL,
  acked_at      DATETIME NULL,
  acked_by      VARCHAR(50) NULL,
  cleared_at    DATETIME NULL,
  vibration_rms  FLOAT NULL,
  vibration_peak FLOAT NULL,
  crest_factor   FLOAT NULL,
  is_simulated   TINYINT(1) NOT NULL DEFAULT 0,
  INDEX idx_device_raised (device_id, raised_at),
  INDEX idx_open (acked_at, cleared_at)
);`;

/**
 * [YAHIA] Create the database itself if it is missing.
 *
 * mysql2 cannot connect to a database that does not exist, so without this the
 * very first run against a clean MySQL fails with "Unknown database
 * 'predictive_maintenance'" and every table migration below is unreachable.
 * That turns "put your credentials in .env" into "put your credentials in .env
 * AND remember to run a CREATE DATABASE you were never told about".
 *
 * Uses a separate short-lived connection with no database selected, then
 * closes it - the pool is already bound to DB_NAME and cannot do this itself.
 */
async function ensureDatabaseExists() {
    let admin;
    try {
        admin = await mysql.createConnection({
            host: process.env.MYSQL_HOST,
            user: process.env.MYSQL_USER,
            password: process.env.MYSQL_PASSWORD,
            // no `database` on purpose
        });
        // DB_NAME comes from .env, not from user input, but it is still
        // interpolated into DDL where placeholders are not allowed - so
        // constrain it to identifier characters rather than trusting it.
        if (!/^[A-Za-z0-9_]+$/.test(DB_NAME)) {
            throw new Error(`unsafe MYSQL_DATABASE name: ${DB_NAME}`);
        }
        const [rows] = await admin.query(
            'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [DB_NAME]);
        if (rows.length === 0) {
            await admin.query(
                `CREATE DATABASE \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
            console.log(`[db] created database ${DB_NAME}`);
        }
    } finally {
        if (admin) await admin.end().catch(() => {});
    }
}

async function initDB() {
    let connection;
    try {
        await ensureDatabaseExists();

        connection = await pool.getConnection();

        await connection.query(BASE_TABLE);
        await connection.query(AI_TABLE);
        await connection.query(ALARMS_TABLE);
        await connection.query(ARM_TABLE);

        const have = await existingColumns(connection, 'sensor_telemetry');
        const missing = ADDED_COLUMNS.filter(([name]) => !have.has(name));

        if (missing.length) {
            // One ALTER for all of them: MySQL rebuilds the table per ALTER
            // statement, so batching matters once there is real data in it.
            const clauses = missing.map(([name, def]) => `ADD COLUMN ${name} ${def}`).join(', ');
            await connection.query(`ALTER TABLE sensor_telemetry ${clauses}`);
            console.log(`[db] migration 002: added ${missing.length} column(s): ${missing.map((m) => m[0]).join(', ')}`);
        }

        if (!(await hasIndex(connection, 'sensor_telemetry', 'idx_device_time'))) {
            await connection.query('ALTER TABLE sensor_telemetry ADD INDEX idx_device_time (device_id, timestamp)');
            console.log('[db] migration 002: added index idx_device_time');
        }

        // [YAHIA] Migration 003 backfill: label the pre-existing history as
        // simulated. Every row currently in this table came from device
        // 'ESP32S3_Motor_Sim' - the simulator, not an ESP32 - but the v1
        // schema had no way to record that, so it sits indistinguishable from
        // hardware data. Anyone charting or screenshotting that history would
        // be presenting simulated readings as measured ones.
        //
        // Matches on the naming convention only, so a genuine hardware node
        // can never be mislabelled.
        const [backfill] = await connection.query(
            `UPDATE sensor_telemetry SET is_simulated = 1
              WHERE is_simulated = 0
                AND (device_id LIKE '%\\_Sim' OR device_id LIKE '%\\_SIM' OR device_id LIKE 'SIM\\_%')`);
        if (backfill.affectedRows > 0) {
            console.log(`[db] migration 003: labelled ${backfill.affectedRows} historical row(s) as simulated`);
        }

        console.log('MySQL Database & Schema Initialized');
    } catch (err) {
        // [YAHIA] Log and continue rather than leaving an unhandled rejection.
        // The backend runs in degraded mode without MySQL: live streaming,
        // status and AI all still work, only history is unavailable. Losing
        // the database on demo day should cost one panel, not the demo.
        console.error('Database connection error:', err.message);
        console.error('       -> backend will run WITHOUT history. Check your .env MYSQL_* values.');
    } finally {
        if (connection) connection.release();
    }
}

initDB();
module.exports = pool;
