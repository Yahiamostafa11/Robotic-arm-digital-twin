#ifndef ARM_GATEWAY_CONFIG_H
#define ARM_GATEWAY_CONFIG_H
// Copy this file to config.h (git-ignored) and fill in your real Wi-Fi + broker values.

// ============================================================================
//  Arm rig gateway configuration (classic ESP32 Dev Module, 30-pin)
//  See ARM_INTEGRATION.md section 4 ("STM32 peripheral assignment") for the
//  wiring this pairs with.
// ============================================================================

// ---------------------------------------------------------------------------
// Wi-Fi Credentials (same network as the motor node - update with yours)
// ---------------------------------------------------------------------------
#define WIFI_SSID        "YOUR_WIFI_NAME"
#define WIFI_PASSWORD    "YOUR_WIFI_PASSWORD"

// ---------------------------------------------------------------------------
// MQTT Broker Settings (your PC's IPv4 address from ipconfig)
// ---------------------------------------------------------------------------
#define MQTT_BROKER_IP   "192.168.1.X"
#define MQTT_BROKER_PORT 1883

// Different topic from the motor node's "factory/motor/telemetry" - the arm
// is a different asset class with a different schema, and lib/normalizeArm.js
// on the backend is the consumer that expects it here (server.js subscribes
// to both topics separately). See ARM_INTEGRATION.md section 5.
#define MQTT_TOPIC_ARM   "factory/arm/telemetry"

// Must be unique per physical MQTT connection, same reasoning as the motor
// node's MQTT_CLIENT_ID - two clients connecting with the same ID fight in a
// reconnect loop forever.
#define MQTT_CLIENT_ID   "ESP32_Arm_Gateway_01"

// ---------------------------------------------------------------------------
// UART-in from the STM32 ("Deve 1 v3.0" board)
// ---------------------------------------------------------------------------
// Classic ESP32's default hardware Serial2 pins - no custom pin remap needed
// in Serial2.begin(). Crossed against the STM32 per ARM_INTEGRATION.md #4:
//   STM32 PA9  (TX) -> here, RX2 (GPIO16)
//   STM32 PA10 (RX) <- here, TX2 (GPIO17)
#define ARM_UART_RX_PIN  16
#define ARM_UART_TX_PIN  17
#define ARM_UART_BAUD    115200

// The STM32 side (UartBridge_program.c) sizes its send buffer at 384 bytes
// for one JSON line. Sized with headroom here so a legitimate line is never
// mistaken for a runaway one.
#define ARM_LINE_MAX_LEN 480

// PubSubClient's compile-time default of 256 bytes is smaller than one arm
// telemetry line (~300-350 bytes) - same fix as the motor node's
// MQTT_BUFFER_BYTES, needed here for the same reason (publish() otherwise
// returns false and sends nothing, with no obvious symptom).
#define MQTT_BUFFER_BYTES 512

#endif
