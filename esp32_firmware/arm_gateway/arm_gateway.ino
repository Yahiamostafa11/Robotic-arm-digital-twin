/**
 * ============================================================================
 *  Arm rig gateway - classic ESP32 Dev Module (30-pin)
 *  UART-in (from the STM32 "Deve 1 v3.0" board) -> MQTT-out
 *  factory/arm/telemetry  |  matches lib/normalizeArm.js's schema
 * ============================================================================
 *
 *  [YAHIA] The STM32 currently wired to the actual rig (only MPU6050 accel,
 *  ACS712 current, a voltage divider, and 2 servos - no DS18B20, no 3rd
 *  servo yet) runs a bring-up firmware that prints plain CSV, not JSON:
 *
 *    X:0.08,Y:0.00,Z:0.99,Pitch:0,Roll:-4,Volt:5.22V,Curr:0.54A,S1_Pos:90,S2_Pos:45
 *
 *  This is NOT the richer ArmRigFirmware/UartBridge_program.c JSON schema
 *  documented in ARM_INTEGRATION.md - that firmware halts at boot if the
 *  DS18B20 doesn't ACK, which it never will on this wiring. Rather than force
 *  a firmware swap the current hardware can't actually support, this gateway
 *  parses the CSV that genuinely matches what's wired, and builds the
 *  backend's JSON schema from only the fields that are real:
 *
 *    Volt      -> bus_voltage_v
 *    Curr      -> current_a
 *    S1_Pos    -> servo_base_deg      (ASSUMPTION - confirm which servo is S1)
 *    S2_Pos    -> servo_pitch_deg     (ASSUMPTION - confirm which servo is S2)
 *    X,Y,Z     -> vibration_rms/peak/crest_factor, computed HERE (see
 *                 accumulateVibration() below), not just relabeled
 *
 *  The STM32 sends one raw, gravity-included instantaneous accel sample per
 *  report (~1 Hz) - not the gravity-removed, high-rate windowed RMS that
 *  vibration_rms actually means (the motor node computes that on-MCU from
 *  500 samples/second). Relabeling the raw sample directly would read ~1g at
 *  rest and immediately blow past the 0.5g critical threshold - a false
 *  alarm, not a measurement. So gravity removal + windowed RMS/peak/crest are
 *  computed here instead, re-tuned for ~1 Hz input - real numbers, just far
 *  coarser than the motor node's (well under 1 Hz of usable bandwidth vs
 *  250 Hz). sample_rate_hz is reported honestly, so
 *  lib/normalizeArm.js's MIN_TRUSTED_SAMPLE_RATE_HZ check correctly flags it
 *  low-confidence rather than the dashboard treating it as equivalent to a
 *  proper broadband reading.
 *
 *  surface_temp_c, acoustic_level, and servo_gripper_deg are sent as JSON
 *  null - "not measured", not zero - so the dashboard shows them as no data
 *  rather than as a false healthy reading. Same reasoning as bus_voltage_v
 *  being omitted entirely elsewhere in this project when a pin wasn't
 *  confirmed.
 * ============================================================================
 */

#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <math.h>

#include "config.h"

WiFiClient espClient;
PubSubClient client(espClient);

static char    lineBuf[ARM_LINE_MAX_LEN];
static size_t  lineLen = 0;
static uint32_t linesRelayed = 0;
static uint32_t linesDropped = 0;

// ---------------------------------------------------------------------------
// Coarse vibration estimate from the MPU6050's X/Y/Z, computed here on the
// gateway since the STM32 only sends one raw (gravity-included) instantaneous
// sample per report, not a proper high-rate window like the motor node's
// firmware does on its own MCU. Same gravity-removal technique as the motor
// node (esp32_firmware/src/main.cpp): a slow EMA tracks the gravity vector,
// subtracted per-sample to leave the AC (motion) component, then RMS/peak are
// aggregated over a small rolling window - just re-tuned for ~1 Hz input
// instead of 500 Hz. GRAVITY_ALPHA is larger here (~10s time constant vs 1s)
// because each "sample" is already ~1s apart; WINDOW_SAMPLES=5 means one
// vibration point roughly every 5 seconds, not every report.
//
// This is real data, not fabricated - but it is far coarser than a proper
// broadband measurement (Nyquist limits it to well under 1 Hz of usable
// bandwidth, vs the motor node's 250 Hz). sample_rate_hz is reported
// honestly, so lib/normalizeArm.js's MIN_TRUSTED_SAMPLE_RATE_HZ check
// correctly flags it low-confidence rather than the dashboard treating it as
// equivalent to a real vibration reading.
// ---------------------------------------------------------------------------
#define VIB_GRAVITY_ALPHA   0.1f
#define VIB_WINDOW_SAMPLES  5

static float   gravX = 0.0f, gravY = 0.0f, gravZ = 0.0f;
static bool    gravSeeded = false;
static double  sumSqX = 0.0, sumSqY = 0.0, sumSqZ = 0.0;
static float   peakG = 0.0f;
static uint8_t windowCount = 0;
static uint32_t lastWindowMs = 0;

struct VibResult {
  bool  valid;
  float rms, peak, crest, rmsX, rmsY, rmsZ;
  uint8_t sampleCount;
  float sampleRateHz;
};

// Feeds one raw accel sample into the rolling window; returns a completed
// window's stats once every VIB_WINDOW_SAMPLES samples, otherwise .valid=false.
static VibResult accumulateVibration(float x, float y, float z) {
  uint32_t nowMs = millis();

  if (!gravSeeded) {
    gravX = x; gravY = y; gravZ = z;
    gravSeeded = true;
    lastWindowMs = nowMs;
    return { false };
  }
  gravX += VIB_GRAVITY_ALPHA * (x - gravX);
  gravY += VIB_GRAVITY_ALPHA * (y - gravY);
  gravZ += VIB_GRAVITY_ALPHA * (z - gravZ);

  const float dx = x - gravX, dy = y - gravY, dz = z - gravZ;
  sumSqX += (double)dx * dx;
  sumSqY += (double)dy * dy;
  sumSqZ += (double)dz * dz;
  const float mag = sqrtf(dx * dx + dy * dy + dz * dz);
  if (mag > peakG) peakG = mag;
  windowCount++;

  if (windowCount < VIB_WINDOW_SAMPLES) return { false };

  VibResult r;
  r.valid = true;
  r.rmsX = sqrtf((float)(sumSqX / windowCount));
  r.rmsY = sqrtf((float)(sumSqY / windowCount));
  r.rmsZ = sqrtf((float)(sumSqZ / windowCount));
  r.rms  = sqrtf(r.rmsX * r.rmsX + r.rmsY * r.rmsY + r.rmsZ * r.rmsZ);
  r.peak = peakG;
  r.crest = (r.rms > 1e-6f) ? (r.peak / r.rms) : 0.0f;
  r.sampleCount = windowCount;
  r.sampleRateHz = (nowMs > lastWindowMs) ? (windowCount * 1000.0f / (nowMs - lastWindowMs)) : 0.0f;

  sumSqX = sumSqY = sumSqZ = 0.0;
  peakG = 0.0f;
  windowCount = 0;
  lastWindowMs = nowMs;
  return r;
}

void setup_wifi() {
  delay(10);
  Serial.print("Connecting to ");
  Serial.println(WIFI_SSID);

  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }

  Serial.println("\nWiFi connected. IP: ");
  Serial.println(WiFi.localIP());
}

void reconnect() {
  while (!client.connected()) {
    Serial.print("Attempting MQTT connection...");
    if (client.connect(MQTT_CLIENT_ID)) {
      Serial.println("connected!");
    } else {
      Serial.print("failed, rc=");
      Serial.print(client.state());
      Serial.println(" trying again in 5 seconds");
      delay(5000);
    }
  }
}

// Parses the STM32 bring-up firmware's CSV line and republishes it as JSON
// matching lib/normalizeArm.js's schema - only the fields this hardware
// actually has wired get a value; everything else is sent as null. See the
// file header for why nothing is guessed or relabeled.
static void relayLine(const char *line, size_t len) {
  if (len == 0) return;

  float x, y, z, volt, curr;
  int pitch, roll, s1Pos, s2Pos;

  int items = sscanf(line,
                     "X:%f,Y:%f,Z:%f,Pitch:%d,Roll:%d,Volt:%fV,Curr:%fA,S1_Pos:%d,S2_Pos:%d",
                     &x, &y, &z, &pitch, &roll, &volt, &curr, &s1Pos, &s2Pos);

  // The older variant of this same bring-up firmware (still possibly in the
  // field) doesn't send servo positions at all - accept that too rather than
  // dropping every line if the STM32 hasn't been reflashed to the newer one.
  bool haveServos = (items == 9);
  if (!haveServos) {
    items = sscanf(line,
                   "X:%f,Y:%f,Z:%f,Pitch:%d,Roll:%d,Volt:%fV,Curr:%fA",
                   &x, &y, &z, &pitch, &roll, &volt, &curr);
  }

  if (items < 7) {
    linesDropped++;
    Serial.printf("Dropped malformed line (%u bytes, parsed %d fields): %.60s\n",
                  (unsigned)len, items, line);
    return;
  }

  Serial.printf("MPU raw: X=%.3fg Y=%.3fg Z=%.3fg (Pitch=%d Roll=%d)\n", x, y, z, pitch, roll);
  if (haveServos) {
    Serial.printf("Servo: S1(base)=%d deg  S2(pitch)=%d deg\n", s1Pos, s2Pos);
  } else {
    Serial.println("Servo: not present in this line (STM32 still on the 7-field format)");
  }

  VibResult vib = accumulateVibration(x, y, z);
  if (vib.valid) {
    Serial.printf("  -> window complete: RMS=%.4fg peak=%.4fg crest=%.2f (n=%u)\n",
                  vib.rms, vib.peak, vib.crest, (unsigned)vib.sampleCount);
  }

  StaticJsonDocument<512> doc;
  doc["device_id"] = "ARM_RIG_01";
  doc["schema"] = 1;
  doc["current_a"] = roundf(curr * 100.0f) / 100.0f;
  doc["bus_voltage_v"] = roundf(volt * 100.0f) / 100.0f;
  // Raw instantaneous accel (gravity included), sent on every line - not
  // gated behind the vibration window like vibration_rms is, so the
  // dashboard can show something that visibly updates every ~1s instead of
  // only every VIB_WINDOW_SAMPLES samples. Informational only, not used by
  // lib/status.js for anything - see the file header for why this is NOT
  // the same thing as vibration_rms.
  doc["accel_x"] = roundf(x * 1000.0f) / 1000.0f;
  doc["accel_y"] = roundf(y * 1000.0f) / 1000.0f;
  doc["accel_z"] = roundf(z * 1000.0f) / 1000.0f;
  if (haveServos) {
    doc["servo_base_deg"] = s1Pos;
    doc["servo_pitch_deg"] = s2Pos;
  }
  if (vib.valid) {
    doc["vibration_rms"] = roundf(vib.rms * 1000.0f) / 1000.0f;
    doc["vibration_peak"] = roundf(vib.peak * 1000.0f) / 1000.0f;
    doc["crest_factor"] = roundf(vib.crest * 100.0f) / 100.0f;
    doc["rms_x"] = roundf(vib.rmsX * 1000.0f) / 1000.0f;
    doc["rms_y"] = roundf(vib.rmsY * 1000.0f) / 1000.0f;
    doc["rms_z"] = roundf(vib.rmsZ * 1000.0f) / 1000.0f;
    doc["sample_count"] = vib.sampleCount;
    doc["sample_rate_hz"] = roundf(vib.sampleRateHz * 100.0f) / 100.0f;
  } else {
    // No completed window yet this call - not "no sensor", just "no new
    // point this second". The dashboard's trend chart simply won't get a
    // new vibration sample until the rolling window fills.
    doc["vibration_rms"] = nullptr;
    doc["vibration_peak"] = nullptr;
    doc["crest_factor"] = nullptr;
  }
  // Not measured by this firmware - explicit null, not omitted, so the
  // backend's normalizeArm() sees "unknown" rather than inferring anything.
  doc["surface_temp_c"] = nullptr;
  doc["acoustic_level"] = nullptr;
  doc["servo_gripper_deg"] = nullptr;

  char outBuf[512];
  size_t outLen = serializeJson(doc, outBuf, sizeof(outBuf));

  if (client.publish(MQTT_TOPIC_ARM, (const uint8_t *)outBuf, outLen)) {
    linesRelayed++;
    Serial.printf("TX (%u bytes) relayed=%u dropped=%u volt=%.2fV curr=%.2fA%s\n",
                  (unsigned)outLen, (unsigned)linesRelayed, (unsigned)linesDropped,
                  volt, curr, haveServos ? "" : " (no servo fields in this line)");
  } else {
    // Same diagnosable-failure philosophy as the motor node: state exactly
    // why, since "publish failed" alone is indistinguishable from a dozen
    // different causes.
    Serial.printf("Publish FAILED (len=%u, mqtt_state=%d, wifi=%d)\n",
                  (unsigned)outLen, client.state(), WiFi.status());
  }
}

void setup() {
  Serial.begin(115200);
  setup_wifi();

  client.setServer(MQTT_BROKER_IP, MQTT_BROKER_PORT);
  client.setBufferSize(MQTT_BUFFER_BYTES);

  Serial2.begin(ARM_UART_BAUD, SERIAL_8N1, ARM_UART_RX_PIN, ARM_UART_TX_PIN);

  Serial.printf("Arm gateway ready. UART2 RX=%d TX=%d @ %u baud -> topic %s\n",
                ARM_UART_RX_PIN, ARM_UART_TX_PIN,
                (unsigned)ARM_UART_BAUD, MQTT_TOPIC_ARM);
}

void loop() {
  if (!client.connected()) {
    reconnect();
  }
  client.loop();

  // Non-blocking line reader. The STM32 reports at roughly 1 Hz (its own
  // sensor windows dominate its loop timing), so there is no tight deadline
  // here - just drain whatever is waiting without ever blocking, so
  // client.loop() keeps getting called and the MQTT keepalive never starves.
  while (Serial2.available()) {
    char c = (char)Serial2.read();

    if (c == '\r') {
      continue;  // UartBridge_program.c sends "\r\n" - skip the CR half
    }

    if (c == '\n') {
      lineBuf[lineLen] = '\0';  // sscanf() needs a real C-string, not just a length
      relayLine(lineBuf, lineLen);
      lineLen = 0;
      continue;
    }

    if (lineLen < (ARM_LINE_MAX_LEN - 1)) {
      lineBuf[lineLen++] = c;
    } else {
      // Runaway line (no '\n' seen in ARM_LINE_MAX_LEN bytes) - a UART
      // framing error or the STM32 rebooting mid-line. Drop what we have
      // and resync on the next newline rather than publishing a truncated,
      // guaranteed-invalid JSON fragment.
      linesDropped++;
      Serial.println("Line exceeded ARM_LINE_MAX_LEN, discarding and resyncing");
      lineLen = 0;
    }
  }
}
