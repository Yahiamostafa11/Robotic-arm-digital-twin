# Arm + sensor hardware integration — architecture

Status: **the entire simulated digital twin is live end-to-end, confirmed in
the actual dashboard in a browser** (2026-09-15): `arm_simulator.js` → MQTT →
`arm_state_bridge.py` → Gazebo's real physics → simulated camera →
`web_video_server` → the "Live simulation" panel, genuinely showing the arm
move. Only the real STM32/ESP32-S3 firmware is still pending, by design —
per your instruction, everything downstream of it was built and verified
with `arm_simulator.js` standing in first. Sections marked `[CONFIRM]` are
assumptions made to keep this document concrete; verify them before
wiring/flashing real hardware.

## How to run it

1. **Windows side**: `npm run broker`, `npm start`, `npm run sim:arm` (or
   real hardware later) - same as the base project.
2. **WSL2 side** (Ubuntu-24.04 distro): `bash ~/arduinobot_ws/run_digital_twin.sh`
   - one command, brings up Gazebo, the three controllers, and the bridge in
   the right order, with waits instead of guessed sleeps. Prints its own IP
   when ready.
3. **`.env`**: set `SIM_STREAM_URL=http://<the IP run_digital_twin.sh just
   printed>:8080`. **This IP changes on every WSL restart** - re-check it
   each session rather than assuming yesterday's value still works. The
   MQTT direction (WSL → Windows) does not need manual attention any more -
   `arm_state_bridge.py` auto-detects the Windows gateway IP itself now.

## Two non-obvious bugs fixed getting here (worth knowing if this breaks again)

1. **gz-sim's stock `empty.sdf` world never loads `gz-sim-sensors-system`.**
   No error anywhere - the camera topic just never produces a frame. Fixed
   with `worlds/arm_world.sdf` (empty.sdf's plugins + Sensors). If a future
   change goes back to a bare `empty.sdf`-style world, the camera will
   silently stop working again.
2. **`web_video_server` does not URL-decode its `topic` query parameter.**
   `encodeURIComponent()` escapes `/` to `%2F`, which then never matches the
   registered topic name and the server just drops the connection
   (`net::ERR_EMPTY_RESPONSE` - not a proper HTTP error). `SimulationView.jsx`
   uses `encodeURI()` instead, which leaves `/` alone. Also: plain
   `<img src=".../stream">` (MJPEG multipart) does not reliably render in
   Chromium-based browsers even when the server is serving valid data -
   confirmed the exact same URL works via `fetch()` from the same page but
   not via `<img>`. The panel fetches `/snapshot` on a timer and hands the
   `<img>` a blob object URL instead of pointing it at the network URL
   directly.

This ties together four things that exist separately today:

1. The motor node (`esp32_firmware/`) — unchanged, working, documented in the
   main [README.md](README.md).
2. The new sensor/servo rig described in your BOM: **STM32F401CC ("Deve 1
   v3.0") + classic ESP32 Dev Module (30-pin) gateway**, 3× SG90 servo,
   MPU6050, ACS712, MAX9814, DS18B20.
3. `arduinobot_ws/` — the ROS 2/Gazebo 5-DOF arm workspace (visualization only,
   no real hardware counterpart today).
4. The dashboard's planned "live arm" panel.

---

## 1. What the new rig actually is

Per your answers: there is **no full 5-DOF real arm** — "we maintain with the
sensors only." The BOM's 3× SG90 servos (Base, Pitch, Gripper) are a small,
cheap, physically-moving test article, not a hardware twin of the Gazebo
model. Their job is to give the sensor suite something real to monitor
(bearing/gearbox wear inside the servos, current draw, vibration, sound),
the same role the induction motor already plays for the ESP32-S3 vibration
node — just smaller and cheaper to instrument.

**`[CONFIRM]`** For the Gazebo mirror: since only 3 of the arm's joints are
physically real, I'm proposing to map the 3 real servo angles onto **3 of the
5 URDF joints** and hold the rest at a fixed default pose (see §7). If that's
not what you want the mirror to show, say so before I build the bridge.

## 2. Hardware inventory

| Part | Qty | Role | Note |
|---|---|---|---|
| STM32F401CC ("Deve 1 v3.0") | 1 | Real-time edge controller | PWM (servos), ADC (ACS712, MAX9814), I2C (MPU6050), OneWire (DS18B20) |
| ESP32 Dev Module (30-pin, classic) | 1 | Gateway — UART-to-MQTT | **Confirmed classic ESP32, not S3** — new PlatformIO env needed (`esp32dev`, not `esp32-s3-devkitc-1`); the motor node's env/board string doesn't apply here. The gateway does no ADC/I2C of its own — the STM32 owns all sensor sampling — so the classic-vs-S3 ADC/pin differences that would matter for a sensor-carrying board don't matter here. |
| ST-Link V2 | 1 | STM32 flashing/debug | |
| SG90 micro servo | 3 | Base / Pitch / Gripper actuators | Open-loop — no position feedback (confirmed) |
| MPU6050 | 1 | Vibration/orientation | Same driver pattern as the motor node |
| ACS712 (5A) | 1 | Servo current draw, stall/jam detection | Needs the divider below |
| DS18B20 | 1 | **Real** casing/surface temperature | This finally fixes the gap the README calls out: the motor node's `imu_temp_c` is honestly the IMU die temp, *not* a real surface reading. This sensor gives you an actual one. |
| MAX9814 | 1 | Acoustic emission (friction/gear noise) | See §8 open item — needs a sampling strategy decided |
| 10kΩ + 20kΩ resistors | 1 set | ACS712 output divider | **Your ratio is correct**: 20k/(10k+20k) = 0.667, so a ~5V ACS712 swing lands at ≤3.33V — safely inside the 3.3V ADC limit on both the STM32 and ESP32-S3. This is exactly the voltage-level fix I flagged earlier — good catch already baked into the BOM. |
| 4.7kΩ resistor | 1 | DS18B20 OneWire pull-up | Standard requirement for the OneWire bus |

**`[RESOLVED]`**: confirmed classic ESP32 Dev Module (30-pin) — no ESP32-S3 in
the actual inventory. One of the two classic ESP32 boards is the arm gateway;
the ESP8266 NodeMCU remains a spare/independent satellite, not used here.

## 3. Roles and topology (updated)

```
STM32F401CC  ──UART──►  ESP32 Dev Module (gateway)  ──MQTT──►  broker  ──►  backend
(servos, ACS712,                                                      │
 MPU6050, DS18B20,                                                    ├─► lib/store.js  (new table)
 MAX9814 — all                                                        ├─► lib/status.js (new rules)
 sampled + actuated                                                   ├─► lib/bus.js    (new SSE event)
 here, deterministically)                                             └─► arm_state_bridge (ROS 2, new)
                                                                              │ sensor_msgs/JointState
                                                                              ▼
                                                                    robot_state_publisher
                                                                              │
                                                              ┌───────────────┴───────────────┐
                                                              ▼                                ▼
                                                        RViz / Gazebo                  dashboard panel
                                                     (camera sensor added)          (MJPEG via web_video_server)
```

Same STM32=slave / ESP32=master relationship as before, for the same
reason: the STM32 has no radio.

## 4. STM32 peripheral assignment — CONFIRMED

Resolved against the "Hardware Integration & Telemetry Masterclass" bring-up
deck (2026-09-15) — no longer a placeholder. Also verified: the 10kΩ/20kΩ
ACS712 divider ratio matches exactly what was already assumed here.

| Function | STM32 pin | ESP32 pin | Notes |
|---|---|---|---|
| Base servo | PB0 | — | 50 Hz PWM |
| Shoulder servo | PB1 | — | 50 Hz PWM |
| Gripper servo | PB2 | — | 50 Hz PWM. **Single servo**, not a mirrored 2-finger gripper — see the §7 update below |
| MPU6050 SCL / SDA | PB6 / PB7 | — | I2C1, same 400 kHz bump the motor node uses and for the same reason |
| DS18B20 | PA2 | — | OneWire, + 4.7kΩ pull-up to 3.3V |
| ACS712 OUT (via divider) | PA0 | — | 10kΩ/20kΩ divider, confirmed correct. Oversample/average per report cycle - current is noisy |
| MAX9814 OUT | PA1 | — | Direct analog, no divider needed. Sampling strategy still open — see §9 item 3 |
| UART bridge | PA9 (TX) / PA10 (RX) | GPIO16 (RX2) / GPIO17 (TX2) | **Crossover**: STM32 TX(PA9)→ESP RX2(GPIO16), STM32 RX(PA10)→ESP TX2(GPIO17). 115200 baud, matching the motor node's `monitor_speed`. GPIO16/17 are the classic ESP32's default hardware `Serial2` pins — no custom `.begin()` pin remap needed on the gateway side. |

**Bench verification steps from the deck, worth keeping as the actual bring-up checklist:**
1. Power rail with no MCUs attached: multimeter reads 4.95–5.20V DC, zero ripple.
2. I2C scanner on PB6/PB7 finds the MPU6050 at address `0x68`.
3. Raw ADC read on PA0 with the rig at rest (zero current) reads ≈2060
   (≈1.65V) — the ACS712's Vcc/2 zero-current center after the ×0.666 divider.
4. Common ground: STM32 and ESP32-S3 GND pins tied directly to one shared
   breadboard GND rail — do this before applying power, not after.
5. 1000µF cap across the 5V rail, **negative stripe to GND** — reversed
   polarity risks heating, gas buildup, and rupture, not just a bad reading.

## 5. Wire protocol

**STM32 → ESP32 (UART):** newline-delimited JSON, one line per report
cycle (recommend 1 Hz, matching the motor node's cadence — keeps both asset
classes on the same dashboard time axis). JSON-over-serial, not a packed
binary struct, on purpose: it's debuggable straight from a serial monitor
during bring-up, which is worth more right now than the few bytes saved —
same bias your existing firmware already shows (`Serial.printf` debug lines
everywhere in `main.cpp`).

```json
{"vibration_rms":0.041,"vibration_peak":0.09,"crest_factor":2.2,
 "rms_x":0.02,"rms_y":0.02,"rms_z":0.01,
 "current_a":0.34,"surface_temp_c":31.2,"acoustic_level":0.18,
 "servo_base_deg":90,"servo_pitch_deg":45,"servo_gripper_deg":0}
```

**ESP32 → MQTT:** a **new topic**, `factory/arm/telemetry`, not the
motor's `factory/motor/telemetry`. This is a different asset class with a
different schema — overloading one topic with two shapes is exactly what
`lib/normalize.js`'s header comment warns against ("every consumer should
deal with one shape, and that branching happens once"). Keep it separate and
let the backend's trust boundary stay a single `if` away from clean.

## 6. Backend integration — extend, don't rewrite

The existing `lib/` pattern generalizes cleanly to a second asset class:

- **`lib/normalizeArm.js`** — same trust-boundary role as `lib/normalize.js`:
  validate, clamp, coerce-or-null. New file rather than branching inside the
  existing one, for the same one-shape-per-consumer reason above.
- **`lib/status.js` gets new rules, not a new file.** This is the direct
  payoff of the diagnostic-engine writeup you pasted: "mechanical load &
  friction detection via current drift," "machine state classification,"
  "overload/jam protection," "undercurrent/decoupling faults" — every one of
  those is a **deterministic threshold rule**, exactly like the existing
  RMS/crest-factor rules. That's not a new module, it's `classify()` growing
  a current-based branch alongside its vibration-based one. It should
  emphatically **not** go through the LLM — same argument the file's header
  comment already makes for vibration.
- **`lib/store.js` + a new migration** — `migrations/004_arm_telemetry.sql`,
  additive-only, following `database.js`'s existing idempotent
  `information_schema` pattern. New table (`arm_telemetry`), not new columns
  bolted onto `sensor_telemetry` — different asset, different shape.
- **`lib/bus.js`** — no new file needed, just a new SSE event name
  (`arm_reading`) through the existing hub.
- **`routes/api.js`** — mirror the existing `/api/latest`, `/api/history`
  endpoints for `device_id`s on the arm topic; the existing per-device
  filtering already generalizes.

## 7. ROS 2 digital-twin bridge

New `rclpy` node, `arm_state_bridge`: subscribes to `factory/arm/telemetry`
over MQTT, republishes `sensor_msgs/JointState` on `/joint_states`.

**`[CONFIRM]` joint mapping** — proposed default, check against your actual
`arduinobot.urdf.xacro` joint names/axes before building this:

| Real servo | URDF joint (proposed) | If wrong |
|---|---|---|
| Base | `joint_1` | swap to whichever joint is the base yaw rotation |
| Pitch | `joint_2` | swap to the matching shoulder/pitch joint |
| Gripper | `joint_4` + `joint_5` (mirrored) | your controller yaml already drives both gripper joints together |
| everything else (`joint_3`, …) | held at a fixed default angle | no physical actuator exists for it |

Be honest in the eventual writeup that this is a **commanded-angle echo, not
sensed truth** — there's no real position feedback (confirmed: open-loop
servos), so the "mirror" shows what was commanded, not what physically
happened. That's the same honesty policy the project already applies to
`imu_temp_c` vs. a real motor temperature — worth stating explicitly rather
than letting a panel assume otherwise.

## 8. Frontend panel — full Gazebo fidelity, no physical camera

Confirmed: there is no physical camera, and none is needed. "The env Mahmoud
built" is the `arduinobot_description`/Gazebo simulation itself — the camera
in this plan is a **simulated sensor added to that URDF**, existing only
inside Gazebo. It's a config addition, not a purchase.

- **Don't** screen-stream the whole Gazebo GUI (noVNC/WebRTC-to-desktop is
  heavy and laggy for something meant to update in real time).
- **Do** add a `<sensor type="camera">` to the robot's xacro (a fixed link,
  rigidly mounted so it always frames the arm — no separate world file
  needed since the current launch spawns into Gazebo's blank `empty.sdf`),
  and serve its image topic over plain HTTP with the standard ROS package
  **`web_video_server`** — it turns any `sensor_msgs/Image` topic into an
  MJPEG stream with zero custom code. The bridge tool needed to get that
  image out of Gazebo and onto a ROS 2 topic — `ros_gz_bridge` — is
  **already declared** in `arduinobot_description/package.xml`; nothing new
  to install. The dashboard panel is then just:
  ```html
  <img src="http://<host>:8080/stream?topic=/arm_camera/image_raw" />
  ```
  wrapped in the click-to-fullscreen/minimize state toggle you described —
  ordinary CSS/React, nothing exotic. This gives you the actual
  physics-rendered Gazebo view (real collisions, lighting, motion) without a
  remote-desktop stack.

**`[CONFIRM]`** Camera placement: a link fixed to the robot itself (simplest,
no new world file) vs. a fixed "CCTV tripod" camera placed in a small custom
world `.sdf` (more realistic feel, one extra file). Defaulting to the
robot-fixed link unless you'd rather have the tripod framing.

## 9. Open items still needing your call

1. ~~**`[CONFIRM]`** Chip identity of the two existing "ESP32 Dev Module
   30-pin" boards~~ — **RESOLVED: classic ESP32**, not S3. Motor-node
   firmware/PlatformIO env does not port over unmodified; gateway firmware
   needs its own `esp32dev` env (§2).
2. **`[CONFIRM]`** The servo→URDF joint mapping in §7.
3. **MAX9814 sampling strategy** — "acoustic emission monitoring" needs a
   real decision: continuous ADC envelope/RMS over a window (same shape as
   the vibration RMS work already done), or a simpler peak-hold. This is a
   small DSP design question in its own right, worth scoping deliberately
   rather than wiring first and deciding later — happy to work through it
   once you're ready.
4. Exact STM32 GPIO pin numbers against your specific Black Pill silkscreen
   (§4 gives peripherals, not pins).

## 10. Build order — status

1. **STM32 firmware — DONE, compiles and links clean.**
   `D:\stmproject\ArmRigFirmware\` (outside this repo — separate Eclipse
   project built from the "Deve 1 v3.0" `STM32FINAL` template). Flashed to
   the board; UART bench verification still pending a USB-to-TTL adapter.
2. **ESP32 gateway firmware — not started (this is next).** Target:
   classic ESP32 Dev Module (30-pin), new `esp32dev` PlatformIO env,
   `Serial2` (GPIO16/17) UART-in from the STM32, republish to
   `factory/arm/telemetry` over MQTT. `arm_simulator.js` publishes directly
   to MQTT in its place until this exists.
3. **Backend — DONE, verified end-to-end.** `lib/normalizeArm.js`,
   `lib/status.js` current/voltage rules (26/26 tests passing, including 9
   new ones), `migrations/004_arm_telemetry.sql` + `database.js`,
   `lib/store.js` arm buffer/history, `server.js` dual-topic routing,
   `routes/api.js` arm endpoints, and `lib/ai.js`'s asset-aware prompt/stub.
   Ran the real pipeline (broker + backend + `npm run sim:arm`) and confirmed:
   a jam correctly fires CRITICAL via the current rule, raises an alarm, and
   produces a coherent stub diagnosis; the motor path is unaffected
   (`npm run sim:bearing` still classifies correctly alongside it).
4. **ROS 2 bridge — DONE, verified live end-to-end (2026-09-15).** Set up
   ROS 2 Jazzy + Gazebo Harmonic in WSL2 (Ubuntu-24.04) and ran the real
   pipeline: `arm_simulator.js` → MQTT → `arm_state_bridge.py` →
   `JointTrajectory` commands → `arm_controller`/`gripper_controller`
   (spawned via `controller_manager`) → Gazebo's physics actually moving the
   robot. Confirmed via `/joint_states` showing non-zero velocities (not
   just position) and two camera snapshots showing the arm in genuinely
   different poses. The joint mapping in section 7 is confirmed correct:
   `joint_1`=base, `joint_2`=pitch, `joint_4`/`joint_5`=mirrored gripper.
   The bridge now publishes **both** `/joint_states` directly (drives RViz's
   TF with no controllers needed) **and** trajectory commands to the real
   controllers (drives Gazebo's physics, which is what any camera sees) -
   see the updated module docstring in `arm_state_bridge.py` for why both
   exist.
5. **Gazebo camera + `web_video_server` + dashboard panel — DONE, verified
   live.** Found and fixed a real bug along the way: gz-sim's stock
   `empty.sdf` world does not load `gz-sim-sensors-system`, so no spawned
   model's `<sensor>` tags - the camera included - were ever processed,
   with no error anywhere in the logs. Fixed with a custom
   `worlds/arm_world.sdf` (stock empty.sdf's plugins + Sensors). Also forced
   `LIBGL_ALWAYS_SOFTWARE=1` and headless (`-s`) rather than fighting GPU
   passthrough through WSLg on a hybrid-graphics laptop - not needed for a
   camera stream, and far more reliable. The topic name guess
   (`/arm_camera/image_raw`) was correct as-is, no fix needed there.
   `ros_gz_bridge` and `web_video_server` both confirmed serving real JPEG
   snapshots (`curl http://localhost:8080/snapshot?topic=/arm_camera/image_raw`).
   The dashboard side (`SimulationView.jsx`, `ArmPanel.jsx`) was already
   checked in a real browser against live simulator data in an earlier pass
   - current/voltage/temp/acoustic/vibration/servo readouts and the
   corner-box ↔ fullscreen ↔ minimize toggle all work.

## 11. What to do next on your machine

1. `colcon build` the workspace (new package: `arduinobot_arm_bridge` — it
   needs `pip install "paho-mqtt<2.0"` first, see its `setup.py` for why the
   version pin matters).
2. Bring up `gazebo.launch.py`, then `gz topic -l | grep camera` and fix the
   `ros_gz_bridge` topic argument if it does not match `arm_camera/image_raw`
   (see the `[CONFIRM]` note in `arduinobot_camera.xacro`).
3. Set `SIM_STREAM_URL` in `.env` to wherever `web_video_server` ends up
   reachable from your browser.
4. `ros2 launch arduinobot_arm_bridge arm_bridge.launch.py`, then
   `npm run sim:arm` (or a fault mode like `--mode=jam`) and confirm the arm
   moves in RViz/Gazebo the way you expect — fix the joint mapping in
   `arm_state_bridge.py`'s parameters if base/pitch/gripper come out
   backwards or on the wrong joints.
5. Only once all of the above looks right: start on the real STM32 firmware,
   now that it has a fully working, tested destination to publish into.
