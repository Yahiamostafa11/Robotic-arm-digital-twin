#!/usr/bin/env python3
"""
arm_state_bridge.py
--------------------------------------------------------------------------
[YAHIA] The real-to-sim (and simulator-to-sim, for now) digital twin bridge.

WHAT THIS DOES AND WHY
Subscribes to the same MQTT topic the backend already ingests
(factory/arm/telemetry, published today by esp32_firmware/src/arm_simulator.js
and eventually by the real ESP32-S3 gateway) and republishes the commanded
servo angles as a standard sensor_msgs/msg/JointState on /joint_states.
robot_state_publisher already subscribes to that topic (see
arduinobot_description's launch files) and uses it to drive the URDF's
transform tree - RViz and Gazebo, and via web_video_server the dashboard's
"live simulation" panel, all render whatever it publishes.

That is the whole trick: this node does not know or care whether the numbers
on the wire came from Gazebo's own physics, the arm_simulator.js stand-in, or
real STM32 firmware someday. Swapping the source of /joint_states IS the
digital-twin switch - see ARM_INTEGRATION.md section 1 and 7.

HONESTY NOTE
The rig is open-loop (confirmed: no real position feedback). What this
publishes is a COMMANDED-ANGLE ECHO, not sensed truth. Do not present the
mirror as proof the physical arm reached that pose - only that it was told to.

JOINT MAPPING  [CONFIRM against arduinobot.urdf.xacro before relying on this]
  servo_base_deg    -> joint_1  (base yaw,    limit -90..+90 deg)
  servo_pitch_deg   -> joint_2  (shoulder,    limit -90..+90 deg)
  servo_gripper_deg -> joint_4 + joint_5 (mirrored gripper fingers)
  joint_3 and everything else: held at 0.0 - no physical actuator drives it.

Both servo_base_deg and servo_pitch_deg are assumed centred on 90 deg (the
standard SG90 neutral position - see arm_simulator.js). Calibrate
base_center_deg/pitch_center_deg as ROS2 parameters if your real servos are
mounted with a different mechanical zero.

TWO PUBLISH TARGETS, ON PURPOSE
  1. /joint_states directly - drives robot_state_publisher's TF, which is
     what RViz shows. Works with no physics engine, no controllers loaded.
  2. /arm_controller/joint_trajectory and /gripper_controller/joint_trajectory
     - commands the actual JointTrajectoryController instances so Gazebo's
     PHYSICS moves the robot, which is what the simulated camera actually
     renders. A camera shows the physics state, not the TF-only ghost - if
     you only do (1), the "live simulation" video panel will never move even
     though RViz would. This needs joint_state_broadcaster/arm_controller/
     gripper_controller actually spawned (arduinobot_controller package) -
     see ARM_INTEGRATION.md.
"""

import json
import math
import re
import subprocess
import threading

import rclpy
from rclpy.node import Node
from sensor_msgs.msg import JointState
from trajectory_msgs.msg import JointTrajectory, JointTrajectoryPoint
from builtin_interfaces.msg import Duration

import paho.mqtt.client as mqtt


def _detect_wsl_gateway():
    """[YAHIA] Under WSL2, 'localhost' does not reliably reach the Windows
    host on this setup (confirmed empirically - plain localhost gave
    connection refused both directions), and the gateway IP is assigned
    fresh by Hyper-V's internal vswitch on every WSL restart, so hardcoding
    it (as the first working test run did) breaks the next time WSL boots.
    Auto-detect it from `ip route`'s default gateway instead - the same
    address `bash -c "echo > /dev/tcp/<gw>/1883"` was manually verified
    against. Falls back to 'localhost' outside WSL (e.g. real Linux)."""
    try:
        out = subprocess.check_output(['ip', 'route'], text=True, timeout=2)
        m = re.search(r'default via (\S+)', out)
        if m:
            return m.group(1)
    except Exception:
        pass
    return 'localhost'


class ArmStateBridge(Node):
    def __init__(self):
        super().__init__('arm_state_bridge')

        # Empty string (the default) means "auto-detect" - see
        # _detect_wsl_gateway(). Pass -p mqtt_host:=<ip> to override.
        self.declare_parameter('mqtt_host', '')
        self.declare_parameter('mqtt_port', 1883)
        self.declare_parameter('mqtt_topic', 'factory/arm/telemetry')

        self.declare_parameter('base_joint', 'joint_1')
        self.declare_parameter('pitch_joint', 'joint_2')
        self.declare_parameter('gripper_joint_4', 'joint_4')
        self.declare_parameter('gripper_joint_5', 'joint_5')

        # Calibration - see the module docstring. Defaults match
        # arm_simulator.js's convention (both servos centred on 90 deg).
        self.declare_parameter('base_center_deg', 90.0)
        self.declare_parameter('pitch_center_deg', 90.0)
        # SG90 sweep this rig's servo_gripper_deg uses, 0..this maps to the
        # gripper's full closed->open range on both fingers.
        self.declare_parameter('gripper_full_scale_deg', 90.0)
        # [YAHIA] Presentation-visibility scaling. The real servo's 0-180 deg
        # sweep maps 1:1 to the URDF's +-90 deg joint_1/joint_2 limits (see
        # arduinobot.urdf.xacro) - already the joint's full physical range,
        # so there was no unused headroom to "map into" without widening the
        # URDF limits too (done alongside this change, to +-120 deg). This
        # factor (90 -> 120 = 4/3) stretches the commanded angle to match,
        # so the same real servo motion now swings the visual joint further
        # - exaggerated versus a literal 1:1 physical mirror, but the point
        # of this knob is stage visibility, not metrology. Set back to 1.0
        # (and the URDF limits back to +-90) to restore a literal mirror.
        self.declare_parameter('angle_scale_factor', 4.0 / 3.0)

        self.base_joint = self.get_parameter('base_joint').value
        self.pitch_joint = self.get_parameter('pitch_joint').value
        self.gripper_joint_4 = self.get_parameter('gripper_joint_4').value
        self.gripper_joint_5 = self.get_parameter('gripper_joint_5').value
        self.base_center = self.get_parameter('base_center_deg').value
        self.pitch_center = self.get_parameter('pitch_center_deg').value
        self.gripper_scale = self.get_parameter('gripper_full_scale_deg').value
        self.angle_scale = self.get_parameter('angle_scale_factor').value

        self.pub = self.create_publisher(JointState, '/joint_states', 10)
        self.arm_traj_pub = self.create_publisher(
            JointTrajectory, '/arm_controller/joint_trajectory', 10)
        self.gripper_traj_pub = self.create_publisher(
            JointTrajectory, '/gripper_controller/joint_trajectory', 10)

        self.declare_parameter('joint3_deg', 0.0)
        # How long the controller is told to take reaching the new pose.
        # Short enough to feel responsive against ~1 Hz telemetry, long
        # enough not to fight the trajectory interpolator.
        self.declare_parameter('trajectory_time_sec', 0.3)

        host = self.get_parameter('mqtt_host').value
        if not host:
            host = _detect_wsl_gateway()
            self.get_logger().info(f'mqtt_host not set - auto-detected gateway: {host}')
        port = self.get_parameter('mqtt_port').value
        topic = self.get_parameter('mqtt_topic').value

        # Requires paho-mqtt < 2.0 - see setup.py for why (the 1.x callback
        # API, which this Client() call and the two handlers below use).
        self._mqtt = mqtt.Client(client_id='arm_state_bridge', protocol=mqtt.MQTTv311)
        self._mqtt.on_connect = self._on_connect
        self._mqtt.on_message = self._on_message
        self._mqtt_topic = topic

        self.get_logger().info(f'Connecting to MQTT {host}:{port}, topic "{topic}"')
        self._mqtt.connect_async(host, port, keepalive=30)
        # paho runs its own network thread; rclpy spins on the main thread.
        # Publishing from the MQTT thread is fine - rclpy publishers are
        # safe to call from any thread, there's just one here at a time.
        self._mqtt.loop_start()

    def _on_connect(self, client, userdata, flags, rc):
        if rc == 0:
            self.get_logger().info('MQTT connected')
            client.subscribe(self._mqtt_topic)
        else:
            self.get_logger().error(f'MQTT connect failed, rc={rc}')

    def _scaled_rad(self, deg, center):
        return math.radians((deg - center) * self.angle_scale)

    def _on_message(self, client, userdata, msg):
        try:
            data = json.loads(msg.payload.decode('utf-8'))
        except (json.JSONDecodeError, UnicodeDecodeError) as e:
            self.get_logger().warning(f'Discarded malformed arm payload: {e}')
            return

        base_deg = data.get('servo_base_deg')
        pitch_deg = data.get('servo_pitch_deg')
        gripper_deg = data.get('servo_gripper_deg')

        names = []
        positions = []

        if base_deg is not None:
            names.append(self.base_joint)
            positions.append(self._scaled_rad(base_deg, self.base_center))
        if pitch_deg is not None:
            names.append(self.pitch_joint)
            positions.append(self._scaled_rad(pitch_deg, self.pitch_center))
        if gripper_deg is not None:
            # frac=0 -> both fingers at their 0.0 limit; frac=1 -> fully
            # spread to their opposite limits. Which physical state ("open"
            # vs "closed") that corresponds to depends on the real gripper's
            # mechanical assembly - verify visually in RViz once you have a
            # real reading, and flip the sign here if it's backwards.
            frac = max(0.0, min(1.0, gripper_deg / self.gripper_scale))
            names.append(self.gripper_joint_4)
            positions.append(-(math.pi / 2) * frac)
            names.append(self.gripper_joint_5)
            positions.append((math.pi / 2) * frac)

        if not names:
            return  # a reading with no servo fields at all - nothing to mirror

        msg_out = JointState()
        msg_out.header.stamp = self.get_clock().now().to_msg()
        msg_out.name = names
        msg_out.position = positions
        self.pub.publish(msg_out)

        # Command the actual controllers too, so Gazebo's physics - and
        # therefore the camera the dashboard streams - moves. See the module
        # docstring: /joint_states alone only drives RViz's TF ghost.
        traj_time = self.get_parameter('trajectory_time_sec').value
        duration = Duration(sec=int(traj_time), nanosec=int((traj_time % 1) * 1e9))

        if base_deg is not None or pitch_deg is not None:
            joint3_rad = math.radians(self.get_parameter('joint3_deg').value)
            arm_traj = JointTrajectory()
            arm_traj.joint_names = [self.base_joint, self.pitch_joint, 'joint_3']
            point = JointTrajectoryPoint()
            point.positions = [
                self._scaled_rad(base_deg, self.base_center) if base_deg is not None else 0.0,
                self._scaled_rad(pitch_deg, self.pitch_center) if pitch_deg is not None else 0.0,
                joint3_rad,
            ]
            point.time_from_start = duration
            arm_traj.points = [point]
            self.arm_traj_pub.publish(arm_traj)

        if gripper_deg is not None:
            frac = max(0.0, min(1.0, gripper_deg / self.gripper_scale))
            gripper_traj = JointTrajectory()
            gripper_traj.joint_names = [self.gripper_joint_4, self.gripper_joint_5]
            point = JointTrajectoryPoint()
            point.positions = [-(math.pi / 2) * frac, (math.pi / 2) * frac]
            point.time_from_start = duration
            gripper_traj.points = [point]
            self.gripper_traj_pub.publish(gripper_traj)

    def destroy_node(self):
        self._mqtt.loop_stop()
        self._mqtt.disconnect()
        super().destroy_node()


def main(args=None):
    rclpy.init(args=args)
    node = ArmStateBridge()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        rclpy.shutdown()


if __name__ == '__main__':
    main()
