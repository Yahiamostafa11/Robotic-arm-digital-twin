import os
from os import pathsep
from ament_index_python.packages import get_package_share_directory, get_package_prefix

from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument, IncludeLaunchDescription, SetEnvironmentVariable
from launch.substitutions import Command, LaunchConfiguration
from launch.launch_description_sources import PythonLaunchDescriptionSource

from launch_ros.actions import Node
from launch_ros.parameter_descriptions import ParameterValue


def generate_launch_description():
    arduinobot_description = get_package_share_directory('arduinobot_description')
    arduinobot_description_share = get_package_prefix('arduinobot_description')
    ros_gz_sim_dir = get_package_share_directory('ros_gz_sim')

    model_arg = DeclareLaunchArgument(name='model', default_value=os.path.join(
                                        arduinobot_description, 'urdf', 'arduinobot.urdf.xacro'
                                      ),
                                      description='Absolute path to robot urdf file'
    )

    model_path = os.path.join(arduinobot_description, "models")
    model_path += pathsep + os.path.join(arduinobot_description_share, "share")

    env_var = SetEnvironmentVariable('GZ_SIM_RESOURCE_PATH', model_path)

    # [YAHIA] Force Mesa's software rasterizer (llvmpipe) instead of trying to
    # use the host GPU through WSLg's passthrough. We only need the camera
    # SENSOR to produce frames for the dashboard stream - not an interactive
    # GUI - and GPU passthrough for a full 3D engine (Ogre2) through WSLg on
    # a hybrid-graphics laptop is a much bigger, flakier ask than a headless
    # test needs. Software rendering is slower but far more reliably
    # available in a VM/container-like environment. Verified: without this,
    # the camera topic produced zero frames and no GUI window ever appeared -
    # the render engine was silently failing to initialize, not just slow.
    force_software_gl = SetEnvironmentVariable('LIBGL_ALWAYS_SOFTWARE', '1')

    robot_description = ParameterValue(Command(['xacro ', LaunchConfiguration('model')]),
                                       value_type=str)

    robot_state_publisher_node = Node(
        package='robot_state_publisher',
        executable='robot_state_publisher',
        parameters=[{'robot_description': robot_description}]
    )

    # [YAHIA] Our own world, not the bare 'empty.sdf' alias - stock empty.sdf
    # does not load gz-sim-sensors-system, so no spawned model's <sensor>
    # tags (the arm's simulated camera included) are ever processed. See
    # worlds/arm_world.sdf's header comment and ARM_INTEGRATION.md section 8.
    world_path = os.path.join(arduinobot_description, 'worlds', 'arm_world.sdf')

    # Start Gazebo Sim
    start_gazebo = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            os.path.join(ros_gz_sim_dir, 'launch', 'gz_sim.launch.py')
        ),
        launch_arguments={
            # -s: server only, no GUI client. We don't need an interactive
            # window for the dashboard's camera stream - only the server-side
            # Sensors system needs to render, and headless is the more
            # reliable ask under WSLg. Drop -s later if you want the
            # interactive window too, now that software rendering works.
            'gz_args': f'-r -s -v 4 {world_path}'
        }.items()
    )

    # Spawn robot - using the correct executable for ros_gz_sim
    spawn_robot = Node(
        package='ros_gz_sim',
        executable='create',  # This is correct for ros_gz_sim
        arguments=[
            '-topic', 'robot_description',
            '-name', 'arduinobot'
        ],
        output='screen'
    )

    # ------------------------------------------------------------------------
    # [YAHIA] Dashboard "live simulation" panel - see ARM_INTEGRATION.md
    # section 8. Two pieces:
    #
    #  1. ros_gz_bridge translates the camera's Gazebo (gz-transport) image
    #     topic into a normal ROS2 sensor_msgs/Image topic. The gz-side topic
    #     name is a [CONFIRM] item - see the comment in
    #     arduinobot_camera.xacro. Update the argument below to whatever
    #     `gz topic -l | grep camera` actually shows once Gazebo is running;
    #     'arm_camera/image_raw' is the name requested in the sensor's
    #     <topic> tag and works on some Gazebo Sim versions unmodified.
    #
    #  2. web_video_server serves that ROS2 image topic as plain MJPEG over
    #     HTTP - no custom code, the dashboard just points an <img> at
    #     http://<host>:8080/stream?topic=/arm_camera/image_raw
    #
    #  Requires: `sudo apt install ros-<distro>-ros-gz-bridge
    #  ros-<distro>-web-video-server` (ros_gz_bridge is already a package.xml
    #  dependency; web_video_server needs adding on whichever machine runs
    #  this launch file).
    # ------------------------------------------------------------------------
    camera_bridge = Node(
        package='ros_gz_bridge',
        executable='parameter_bridge',
        arguments=['/arm_camera/image_raw@sensor_msgs/msg/Image@gz.msgs.Image'],
        output='screen'
    )

    web_video_server = Node(
        package='web_video_server',
        executable='web_video_server',
        output='screen'
    )

    return LaunchDescription([
        env_var,
        force_software_gl,
        model_arg,
        start_gazebo,
        robot_state_publisher_node,
        spawn_robot,
        camera_bridge,
        web_video_server,
    ])