"""
[YAHIA] Starts the MQTT-to-ROS2 digital twin bridge alone, so the joint
mapping can be sanity-checked in RViz without Gazebo, a camera, or
web_video_server in the loop yet - see ARM_INTEGRATION.md section 10,
phase 4. Bring up arduinobot_description's display.launch.py (or
gazebo.launch.py) in a separate terminal first so there is a
robot_state_publisher + RViz/Gazebo already listening on /joint_states.
"""

from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node


def generate_launch_description():
    # Empty default = auto-detect the WSL2 gateway IP (see arm_state_bridge.py's
    # _detect_wsl_gateway()) - do not hardcode 'localhost' or an IP here, both
    # were confirmed unreliable/non-persistent across WSL restarts.
    mqtt_host_arg = DeclareLaunchArgument('mqtt_host', default_value='')
    mqtt_port_arg = DeclareLaunchArgument('mqtt_port', default_value='1883')
    mqtt_topic_arg = DeclareLaunchArgument('mqtt_topic', default_value='factory/arm/telemetry')

    bridge_node = Node(
        package='arduinobot_arm_bridge',
        executable='arm_state_bridge',
        name='arm_state_bridge',
        output='screen',
        parameters=[{
            'mqtt_host': LaunchConfiguration('mqtt_host'),
            'mqtt_port': LaunchConfiguration('mqtt_port'),
            'mqtt_topic': LaunchConfiguration('mqtt_topic'),
        }],
    )

    return LaunchDescription([
        mqtt_host_arg,
        mqtt_port_arg,
        mqtt_topic_arg,
        bridge_node,
    ])
