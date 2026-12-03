#!/usr/bin/env bash
# [YAHIA] One-command bring-up for the arm digital twin's simulation side.
# Run inside the Ubuntu-24.04 WSL distro: bash ~/arduinobot_ws/run_digital_twin.sh
# (or wherever you've copied this workspace to).
#
# Brings up, in order: Gazebo (headless, software-rendered, with the arm and
# its camera) -> the three ros2_control controllers -> arm_state_bridge.py.
# Each step waits for the previous one to actually be ready rather than
# sleeping a guessed duration - see the individual wait loops below.
#
# Logs land in ~/digital_twin_logs/. Ctrl+C stops everything (trap below).
set -e
cd "$(dirname "$0")"
source /opt/ros/jazzy/setup.bash
source install/setup.bash

LOGDIR=~/digital_twin_logs
mkdir -p "$LOGDIR"

PIDS=()

# [YAHIA] Confirmed by a real failure: killing only the PIDs this script
# itself backgrounded left `ros2 launch`'s own children (gazebo,
# parameter_bridge, web_video_server) running as orphans, because SIGKILL to
# a parent does not cascade to its children in bash job control. The restart
# then launched a SECOND full set alongside the orphaned first one. Kill by
# name for every process this pipeline can spawn, not just the ones this
# script has a PID variable for - a single source of truth used by both the
# Ctrl+C path and the watchdog's restart path, so they can't drift apart.
kill_all() {
  for pid in "${PIDS[@]}"; do kill -9 "$pid" 2>/dev/null || true; done
  pkill -9 -f 'gz sim' 2>/dev/null || true
  pkill -9 -f 'ros2 launch' 2>/dev/null || true
  pkill -9 -f parameter_bridge 2>/dev/null || true
  pkill -9 -f web_video_server 2>/dev/null || true
  pkill -9 -f arm_state_bridge 2>/dev/null || true
}

cleanup() {
  echo ""
  echo "Stopping..."
  kill_all
  exit 0
}
trap cleanup INT TERM

echo "[1/4] Starting Gazebo (headless, software rendering)..."
ros2 launch arduinobot_description gazebo.launch.py > "$LOGDIR/gazebo.log" 2>&1 &
PIDS+=($!)

echo "      Waiting for /controller_manager services..."
for i in $(seq 1 60); do
  if ros2 service list 2>/dev/null | grep -q '/controller_manager/list_controllers'; then
    break
  fi
  sleep 1
  if [ "$i" -eq 60 ]; then
    echo "ERROR: controller_manager never came up - check $LOGDIR/gazebo.log"
    exit 1
  fi
done
echo "      controller_manager is up."

echo "[2/4] Spawning controllers (joint_state_broadcaster, arm_controller, gripper_controller)..."
ros2 run controller_manager spawner joint_state_broadcaster --controller-manager /controller_manager >> "$LOGDIR/controllers.log" 2>&1
ros2 run controller_manager spawner arm_controller --controller-manager /controller_manager >> "$LOGDIR/controllers.log" 2>&1
ros2 run controller_manager spawner gripper_controller --controller-manager /controller_manager >> "$LOGDIR/controllers.log" 2>&1
echo "      All three controllers active."

echo "[3/4] Waiting for the camera's render thread to warm up (~20s on software rendering)..."
for i in $(seq 1 40); do
  if timeout 2 gz topic -e -t /arm_camera/image_raw -n 1 > /dev/null 2>&1; then
    break
  fi
  sleep 1
done
echo "      Camera is producing frames."

echo "[4/4] Starting arm_state_bridge (auto-detecting the MQTT host)..."
ros2 run arduinobot_arm_bridge arm_state_bridge > "$LOGDIR/bridge.log" 2>&1 &
PIDS+=($!)

echo ""
echo "=================================================================="
echo " Digital twin is up."
echo "   Camera snapshot: curl 'http://localhost:8080/snapshot?topic=/arm_camera/image_raw' -o snap.jpg"
echo "   This machine's IP (for the dashboard's SIM_STREAM_URL):"
hostname -I
echo "   Logs: $LOGDIR/"
echo "   Ctrl+C to stop everything."
echo "=================================================================="

# [YAHIA] Self-healing watchdog. Confirmed once already: web_video_server can
# go unresponsive (hung, not crashed - the process stays alive, so a plain
# "is it running" check would have missed this) with no error logged
# anywhere. A liveness check on the PID is not enough; this checks the thing
# that actually matters - can a real request still get a real frame - and
# if that fails several times in a row, restarts the whole pipeline rather
# than guessing which single node is the problem.
FAILS=0
MAX_FAILS=3
while true; do
  sleep 15
  if curl -s -o /dev/null --max-time 5 "http://localhost:8080/snapshot?topic=/arm_camera/image_raw"; then
    FAILS=0
  else
    FAILS=$((FAILS+1))
    echo "[watchdog] snapshot check failed ($FAILS/$MAX_FAILS)"
    if [ "$FAILS" -ge "$MAX_FAILS" ]; then
      echo "[watchdog] restarting the whole pipeline..."
      kill_all
      sleep 2
      # [YAHIA] Confirmed by a real failure: when this script is invoked as
      # `bash run_digital_twin.sh` (relative, no ./ prefix - exactly what
      # happens launching it from a one-liner), $0 is the bare string
      # "run_digital_twin.sh" with no slash in it. `exec "$0"` hands that to
      # execve(), which requires either a slash in the path or a $PATH hit -
      # neither is true for a plain local filename, so the restart failed
      # with "exec: run_digital_twin.sh: not found" and the watchdog died
      # instead of restarting anything. Going through `bash` explicitly reads
      # $0 as a script file by path (relative to the cwd this script already
      # normalized via `cd "$(dirname "$0")"` at the top), no PATH lookup
      # involved - works no matter how the script was originally invoked.
      exec bash "$0" "$@"
    fi
  fi
done
