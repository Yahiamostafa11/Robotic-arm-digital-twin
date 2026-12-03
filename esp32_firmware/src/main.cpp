/**
 * ============================================================================
 *  IoT Predictive Maintenance - ESP32-S3 Edge Node
 *  factory/motor/telemetry  |  payload schema v2
 * ============================================================================
 *
 *  [YAHIA] This file was rewritten on top of Oday's original. Every functional
 *  change is marked with a "[YAHIA]" comment explaining WHY, so the diff can be
 *  reviewed line by line. Nothing was changed for style reasons alone.
 *
 *  ---------------------------------------------------------------------------
 *  WHY THE REWRITE (the short version, for the defense)
 *  ---------------------------------------------------------------------------
 *  The previous loop() took ONE instantaneous accelerometer sample and then
 *  delay(2000). Vibration on a small DC motor lives at tens-to-hundreds of Hz.
 *  Sampling that waveform at 0.5 Hz does not measure it - it aliases it. Two
 *  consecutive readings from a perfectly healthy motor could differ by more
 *  than the backend's anomaly threshold, purely by chance.
 *
 *  A vibration measurement is an AGGREGATE OVER A WINDOW, not a sample. This
 *  firmware now samples at ~500 Hz for 1 second and publishes the statistics
 *  of that window: RMS, peak, and crest factor. That is what an industrial
 *  condition-monitoring device actually reports, and it is the number the
 *  ISO 10816 / ISO 20816 severity bands are defined against.
 *
 *  ---------------------------------------------------------------------------
 *  THE THREE FIELDS THAT WERE NOT REAL
 *  ---------------------------------------------------------------------------
 *  The old payload published six "sensor" fields. Three of them were fiction:
 *
 *    current      = 2.4    <- a hardcoded literal. No current sensor is fitted.
 *    sound_level  = 45.0   <- a hardcoded literal. No microphone is fitted.
 *    temperature  = temp.temperature
 *                          <- this is the MPU-6050's OWN SILICON DIE
 *                             temperature, not the motor's. It reads roughly
 *                             ambient+5 C and physically cannot reach the
 *                             75 C threshold that server.js tests against.
 *                             That branch of the anomaly rule was dead code.
 *
 *  [YAHIA] current and sound_level are now published as JSON null, and the die
 *  temperature is renamed imu_temp_c so nobody mistakes it for a motor
 *  temperature. A dashboard that shows an invented number as a measurement is
 *  worse than one that shows nothing - it will not survive a question from the
 *  panel. If we later fit an ACS712 (current) or a MAX9814 (sound), they drop
 *  straight into these slots and nothing downstream has to change.
 *
 *  ---------------------------------------------------------------------------
 *  KNOWN LIMITS - state these before the panel finds them
 *  ---------------------------------------------------------------------------
 *  - ~500 Hz sampling => 250 Hz usable bandwidth (Nyquist). That covers the 1x
 *    running speed and the low-order harmonics of this motor, but NOT bearing
 *    high-frequency signatures (BPFO/BPFI often sit above 1 kHz). We report a
 *    broadband severity trend, not a bearing fault classifier.
 *  - The MPU-6050's internal anti-alias filter is set to its widest setting
 *    (260 Hz) so we do not filter away the very signal we are measuring. Energy
 *    above 260 Hz is attenuated rather than removed, so it folds back in
 *    slightly attenuated. Accepted for a broadband trend; called out honestly.
 *  - Gravity is removed statistically (see the EMA below), not with a hardware
 *    high-pass. That is correct as long as the sensor's orientation is fixed,
 *    which it is - it is bonded to the motor housing.
 * ============================================================================
 */

#include <Arduino.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Adafruit_MPU6050.h>
#include <Adafruit_Sensor.h>
#include <Wire.h>
#include <math.h>

#include "config.h"

WiFiClient espClient;
PubSubClient client(espClient);
Adafruit_MPU6050 mpu;

// [YAHIA] Standard gravity, used to convert the Adafruit driver's m/s^2 output
// into g. Industrial vibration limits are quoted in g (or mm/s), never m/s^2,
// so we convert once here and publish g everywhere.
static const float G_MS2 = 9.80665f;

// ---------------------------------------------------------------------------
// [YAHIA] Gravity-tracking state.
//
// The accelerometer measures gravity + motion. At rest, whichever axis points
// down reads ~1.0 g and the others ~0.0 g. The old firmware published that raw
// value straight out, which is why simulator.js and the real hardware never
// agreed: the simulator generated 0.1-0.3 for Z while the real device would
// have published ~1.0 for whichever axis faced down.
//
// We track the gravity vector with a slow exponential moving average and
// subtract it per sample. The EMA time constant is ~1 s, i.e. a ~0.16 Hz
// high-pass: far below any real vibration frequency, so it removes the DC
// orientation component without touching the signal we care about. This also
// means the node self-calibrates - remount the sensor at any angle and it
// re-converges in about a second, with no recalibration step.
// ---------------------------------------------------------------------------
static float gravX = 0.0f, gravY = 0.0f, gravZ = 0.0f;
static bool  gravSeeded = false;
static uint8_t warmupWindows = GRAVITY_WARMUP_WINDOWS;

static void publishTelemetry(float rmsX, float rmsY, float rmsZ,
                             float rmsTotal, float peak, float crest,
                             uint32_t nSamples, float actualRateHz,
                             float imuTempC);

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

void setup() {
  Serial.begin(115200);
  setup_wifi();
  client.setServer(MQTT_BROKER_IP, MQTT_BROKER_PORT);

  // [YAHIA] CRITICAL FIX - this one would have silently broken the demo.
  // PubSubClient's default MQTT_MAX_PACKET_SIZE is 256 bytes, and publish()
  // returns false and sends NOTHING if the packet exceeds it. The v2 payload
  // is ~330 bytes. Without this line the ESP32 would connect fine, print no
  // error you would notice, and simply never deliver a message. The old
  // payload fitted in 256 bytes by luck, not by design.
  client.setBufferSize(MQTT_BUFFER_BYTES);

  // [YAHIA] 400 kHz I2C (was the 100 kHz default). At 100 kHz a full 14-byte
  // burst read costs ~1.4 ms, which caps the sample rate near 700 Hz before
  // any other overhead. 400 kHz gives us the headroom to actually hit 500 Hz
  // with margin. Keep SDA/SCL wiring under ~10 cm - see the EMI note in the
  // project docs; a motor is a hostile neighbour for an I2C bus.
  Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);
  Wire.setClock(400000);

  if (!mpu.begin()) {
    Serial.println("Failed to find MPU6050 chip!");
    // [YAHIA] The original fell through and ran the main loop anyway,
    // publishing zeros forever. Zeros are indistinguishable from "perfectly
    // healthy motor" downstream, which is the most dangerous possible failure
    // mode for a condition-monitoring device. Halt loudly instead.
    while (1) {
      Serial.println("MPU6050 not responding - check I2C wiring. Halted.");
      delay(2000);
    }
  }
  Serial.println("MPU6050 Initialized!");

  // [YAHIA] Sensor configuration for vibration, none of which the original set
  // (it ran on the power-on defaults, which are tuned for orientation sensing,
  // not vibration).
  //
  //   Range +-8 g : a small DC motor with induced unbalance produces peaks of
  //                 a few g. +-2 g would clip on impacts and clipping looks
  //                 exactly like a fault. +-16 g would waste half our ADC
  //                 resolution. +-8 g is the right compromise here.
  //
  //   Bandwidth 260 Hz : the WIDEST setting the MPU-6050 offers. The default
  //                 DLPF setting rolls off around 44 Hz, which would have
  //                 filtered out most of the vibration energy we are trying to
  //                 measure. This is the single most important sensor setting
  //                 in the file.
  mpu.setAccelerometerRange(MPU6050_RANGE_8_G);
  mpu.setFilterBandwidth(MPU6050_BAND_260_HZ);

  Serial.printf("Sampling %u Hz over %u ms windows -> topic %s\n",
                (unsigned)TARGET_SAMPLE_HZ, (unsigned)WINDOW_MS, MQTT_TOPIC_DATA);
}

void loop() {
  if (!client.connected()) {
    reconnect();
  }
  client.loop();

  // -------------------------------------------------------------------------
  // [YAHIA] THE CORE CHANGE: acquire one full window, then publish its
  // statistics. Replaces "one sample + delay(2000)".
  //
  // We accumulate the sum of squares of the gravity-removed acceleration on
  // each axis. Because the mean of the gravity-removed signal is ~0 by
  // construction, sqrt(sum(d^2)/n) IS the AC RMS - the standard broadband
  // vibration severity metric. No buffer of samples is stored, so this runs in
  // constant memory (a handful of floats) regardless of window length or rate.
  // -------------------------------------------------------------------------
  const uint32_t samplePeriodUs = 1000000UL / TARGET_SAMPLE_HZ;
  const uint32_t windowStartUs  = micros();
  const uint32_t windowEndUs    = windowStartUs + (WINDOW_MS * 1000UL);

  double sumSqX = 0.0, sumSqY = 0.0, sumSqZ = 0.0;
  float  peakG  = 0.0f;
  uint32_t n    = 0;
  float lastTempC = 0.0f;

  uint32_t nextSampleUs = windowStartUs;

  while ((int32_t)(micros() - windowEndUs) < 0) {
    // [YAHIA] Fixed-rate pacing. Using delay() inside the loop would make the
    // effective sample rate depend on how long the I2C read happened to take,
    // and an unknown sample rate makes the RMS unreproducible. We schedule
    // against an absolute deadline instead, and we report the rate we ACTUALLY
    // achieved in the payload so the backend can tell if the node is
    // struggling. A measurement you cannot reproduce is not a measurement.
    while ((int32_t)(micros() - nextSampleUs) < 0) { /* spin to deadline */ }
    nextSampleUs += samplePeriodUs;

    sensors_event_t a, g, temp;
    mpu.getEvent(&a, &g, &temp);

    const float ax = a.acceleration.x / G_MS2;   // [YAHIA] m/s^2 -> g
    const float ay = a.acceleration.y / G_MS2;
    const float az = a.acceleration.z / G_MS2;
    lastTempC = temp.temperature;

    if (!gravSeeded) {
      // [YAHIA] Seed the EMA with the first sample instead of starting from
      // zero, otherwise the filter spends its first second converging from 0
      // toward 1 g and reports that convergence ramp as enormous vibration.
      gravX = ax; gravY = ay; gravZ = az;
      gravSeeded = true;
    } else {
      gravX += GRAVITY_ALPHA * (ax - gravX);
      gravY += GRAVITY_ALPHA * (ay - gravY);
      gravZ += GRAVITY_ALPHA * (az - gravZ);
    }

    // [YAHIA] Gravity-removed (AC) acceleration - the actual vibration.
    const float dx = ax - gravX;
    const float dy = ay - gravY;
    const float dz = az - gravZ;

    sumSqX += (double)dx * dx;
    sumSqY += (double)dy * dy;
    sumSqZ += (double)dz * dz;

    // [YAHIA] Peak is the largest instantaneous deviation magnitude in the
    // window. Together with RMS it gives the crest factor below.
    const float mag = sqrtf(dx * dx + dy * dy + dz * dz);
    if (mag > peakG) peakG = mag;

    n++;
  }

  if (n == 0) return;  // defensive; cannot happen with a sane WINDOW_MS

  const float rmsX = sqrtf((float)(sumSqX / n));
  const float rmsY = sqrtf((float)(sumSqY / n));
  const float rmsZ = sqrtf((float)(sumSqZ / n));

  // [YAHIA] Broadband severity: the RMS of the resultant vector. Note this is
  // sqrt(rmsX^2 + rmsY^2 + rmsZ^2), NOT the sqrt(.../3) that appears in the
  // project PDF. Dividing by 3 would compute the mean per-axis energy, which
  // understates the true resultant by a factor of sqrt(3) and is not what any
  // vibration standard means by "overall RMS". Worth knowing the docs are
  // wrong here, because it is exactly the kind of thing a panel checks.
  const float rmsTotal = sqrtf(rmsX * rmsX + rmsY * rmsY + rmsZ * rmsZ);

  // [YAHIA] Crest factor = peak / RMS. This is a genuinely useful second
  // indicator and costs us nothing: a rising RMS with a FLAT crest factor
  // suggests unbalance or looseness (energy spread across the waveform),
  // while a rising crest factor at near-constant RMS suggests impacting -
  // early bearing or gear damage. It is the cheapest way to distinguish two
  // fault families without an FFT, and it gives the AI layer something
  // meaningful to reason about beyond a single scalar.
  const float crest = (rmsTotal > 1e-6f) ? (peakG / rmsTotal) : 0.0f;

  const float elapsedS   = (micros() - windowStartUs) / 1000000.0f;
  const float actualRate = (elapsedS > 0.0f) ? (n / elapsedS) : 0.0f;

  if (warmupWindows > 0) {
    // [YAHIA] Discard the first windows entirely. The gravity EMA is still
    // settling and would report a large false vibration reading - which would
    // fire a CRITICAL alert (and, in the old design, an LLM call) every single
    // time the board reboots.
    warmupWindows--;
    Serial.printf("[warmup] discarding window (%u samples, %.0f Hz)\n",
                  (unsigned)n, actualRate);
    return;
  }

  publishTelemetry(rmsX, rmsY, rmsZ, rmsTotal, peakG, crest,
                   n, actualRate, lastTempC);
}

static void publishTelemetry(float rmsX, float rmsY, float rmsZ,
                             float rmsTotal, float peak, float crest,
                             uint32_t nSamples, float actualRateHz,
                             float imuTempC) {
  // [YAHIA] Was StaticJsonDocument<256>. The v2 payload does not fit in 256
  // bytes; ArduinoJson would have silently truncated it into invalid JSON and
  // the backend's JSON.parse would have thrown on every message.
  StaticJsonDocument<512> doc;

  doc["device_id"]      = DEVICE_ID;
  doc["schema"]         = 2;                 // [YAHIA] lets the backend accept
                                             // both old and new nodes safely
  doc["uptime_ms"]      = millis();

  // --- measured vibration (all values in g, gravity removed) ---------------
  doc["vibration_rms"]  = roundf(rmsTotal * 1000.0f) / 1000.0f;
  doc["vibration_peak"] = roundf(peak     * 1000.0f) / 1000.0f;
  doc["crest_factor"]   = roundf(crest    * 100.0f)  / 100.0f;
  doc["rms_x"]          = roundf(rmsX * 1000.0f) / 1000.0f;
  doc["rms_y"]          = roundf(rmsY * 1000.0f) / 1000.0f;
  doc["rms_z"]          = roundf(rmsZ * 1000.0f) / 1000.0f;

  // --- measurement provenance ----------------------------------------------
  // [YAHIA] Publishing HOW the number was produced, not just the number. If
  // the node is thermally throttling or the I2C bus is degrading, the achieved
  // rate drops and the dashboard can show the reading as untrustworthy instead
  // of quietly plotting a bad value as if it were fine.
  doc["sample_count"]   = nSamples;
  doc["sample_rate_hz"] = roundf(actualRateHz * 10.0f) / 10.0f;
  doc["window_ms"]      = WINDOW_MS;

  // --- honestly-named sensor temperature ------------------------------------
  // [YAHIA] Renamed from "temperature". This is the MPU-6050 die temperature.
  // It is a useful health signal for the SENSOR NODE, and it is not, and never
  // was, the motor's temperature.
  doc["imu_temp_c"]     = roundf(imuTempC * 10.0f) / 10.0f;

  // --- backward compatibility ------------------------------------------------
  // [YAHIA] Oday's server.js reads vibration_x/y/z and temperature. These
  // aliases keep the existing backend working unchanged while we migrate, so
  // this firmware can be flashed without coordinating a same-day backend
  // deploy. Delete this block once the v2 backend is on main.
  doc["vibration_x"]    = doc["rms_x"];
  doc["vibration_y"]    = doc["rms_y"];
  doc["vibration_z"]    = doc["rms_z"];
  doc["temperature"]    = doc["imu_temp_c"];

  // --- fields with no sensor fitted -----------------------------------------
  // [YAHIA] Explicit nulls, not invented constants. null means "we do not
  // measure this"; 2.4 meant "we measure this and it is 2.4", which was false.
  // The dashboard renders these as "no sensor fitted" rather than as data.
  doc["current"]        = nullptr;
  doc["sound_level"]    = nullptr;

  char buffer[512];
  const size_t len = serializeJson(doc, buffer, sizeof(buffer));

  if (client.publish(MQTT_TOPIC_DATA, buffer, len)) {
    Serial.printf("TX rms=%.3fg peak=%.3fg crest=%.2f n=%u @%.0fHz\n",
                  rmsTotal, peak, crest, (unsigned)nSamples, actualRateHz);
  } else {
    // [YAHIA] Now actually diagnosable. The old version printed "Publish
    // failed!" with no state, which is indistinguishable from a broker being
    // down, a buffer overflow, or a dropped Wi-Fi association.
    Serial.printf("Publish FAILED (len=%u, mqtt_state=%d, wifi=%d)\n",
                  (unsigned)len, client.state(), WiFi.status());
  }
}
