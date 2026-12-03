#ifndef CONFIG_H
#define CONFIG_H

// ============================================================================
//  Edge node configuration
//  [YAHIA] Extended from Oday's original. Original entries kept verbatim;
//  every added block is marked and explained.
// ============================================================================

// ---------------------------------------------------------------------------
// Wi-Fi Credentials (Update with your local network details)
// ---------------------------------------------------------------------------
#define WIFI_SSID        "YOUR_WIFI_NAME"
#define WIFI_PASSWORD    "YOUR_WIFI_PASSWORD"

// ---------------------------------------------------------------------------
// MQTT Broker Settings (Your PC's IPv4 address from ipconfig)
// ---------------------------------------------------------------------------
#define MQTT_BROKER_IP   "192.168.1.X"
#define MQTT_BROKER_PORT 1883
#define MQTT_TOPIC_DATA  "factory/motor/telemetry"

// [YAHIA] Was hardcoded inline in reconnect() as "ESP32S3_Motor_Node". Pulled
// out because MQTT client IDs must be UNIQUE per broker connection: if two
// nodes ever connect with the same ID, the broker disconnects the first one
// and they fight in a reconnect loop forever. Give every physical board its
// own ID here.
#define MQTT_CLIENT_ID   "ESP32S3_Motor_Node_01"

// [YAHIA] The device identity that appears in the database and on the
// dashboard. Must be unique per physical motor being monitored.
#define DEVICE_ID        "ESP32S3_Motor_01"

// [YAHIA] PubSubClient's compile-time default is 256 bytes and publish()
// silently fails (returns false, sends nothing) on anything larger. The v2
// payload is ~330 bytes. See the setBufferSize() call in main.cpp.
#define MQTT_BUFFER_BYTES 512

// ---------------------------------------------------------------------------
// [YAHIA] I2C pin mapping
//
// IMPORTANT: these must match your physical wiring. The project PDF specifies
// SDA=21 / SCL=22, but that is the pinout for the CLASSIC ESP32 devkit. This
// project's platformio.ini targets esp32-s3-devkitc-1, whose Arduino default
// I2C pins are GPIO 8 (SDA) and GPIO 9 (SCL). The original code called a bare
// Wire.begin() and so silently used whichever default the core provided.
//
// Set these to whatever you actually soldered. If mpu.begin() fails at boot,
// this is the first thing to check.
// ---------------------------------------------------------------------------
#define I2C_SDA_PIN      8
#define I2C_SCL_PIN      9

// ---------------------------------------------------------------------------
// [YAHIA] Vibration acquisition parameters
//
// TARGET_SAMPLE_HZ  Sampling rate inside a window. 500 Hz gives 250 Hz of
//                   usable bandwidth (Nyquist), which covers the motor's
//                   running speed and its low harmonics. Raising this beyond
//                   ~800 Hz is pointless: the I2C burst read becomes the
//                   bottleneck and the MPU-6050's own accel output rate is
//                   1 kHz. The firmware reports the rate it ACHIEVED, so
//                   check the dashboard rather than trusting this number.
//
// WINDOW_MS         Length of each aggregation window, i.e. one published
//                   reading per second. Longer windows are smoother and more
//                   statistically stable but slower to react to a fault;
//                   1 s is the usual compromise for trend monitoring and it
//                   makes the dashboard's time axis trivially readable.
// ---------------------------------------------------------------------------
#define TARGET_SAMPLE_HZ 500
#define WINDOW_MS        1000

// ---------------------------------------------------------------------------
// [YAHIA] Gravity-removal filter
//
// GRAVITY_ALPHA is the per-sample coefficient of the EMA that tracks the
// static gravity vector, so it can be subtracted to leave only vibration.
//
//   alpha ~= dt / tau,  dt = 1/500 s = 2 ms,  tau = 1 s  ->  alpha = 0.002
//
// That is a ~0.16 Hz high-pass corner: it removes the DC orientation
// component while leaving every real vibration frequency untouched. Increase
// alpha only if the sensor's orientation genuinely changes during operation -
// on a housing-bonded sensor it does not.
//
// GRAVITY_WARMUP_WINDOWS discards the first N windows after boot while the
// EMA converges, so a reboot does not emit a false CRITICAL reading.
// ---------------------------------------------------------------------------
#define GRAVITY_ALPHA           0.002f
#define GRAVITY_WARMUP_WINDOWS  2

#endif
