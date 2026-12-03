from setuptools import find_packages, setup

package_name = 'arduinobot_arm_bridge'

setup(
    name=package_name,
    version='0.0.1',
    packages=find_packages(exclude=['test']),
    data_files=[
        ('share/ament_index/resource_index/packages',
            ['resource/' + package_name]),
        ('share/' + package_name, ['package.xml']),
        ('share/' + package_name + '/launch', ['launch/arm_bridge.launch.py']),
    ],
    # [YAHIA] Pinned below 2.0 on purpose: paho-mqtt 2.x changed the Client()
    # constructor (requires callback_api_version) and the on_connect/
    # on_message callback signatures. arm_state_bridge.py uses the 1.x-style
    # API. `pip install paho-mqtt` today would silently pull 2.x and the
    # node would fail at the mqtt.Client(...) call - pin it here instead of
    # finding that out at bring-up time.
    install_requires=['setuptools', 'paho-mqtt<2.0'],
    zip_safe=True,
    maintainer='mahmoudelsoly',
    maintainer_email='oudo214@gmail.com',
    description='MQTT-to-ROS2 digital twin bridge for the arm/sensor rig.',
    license='TODO: License declaration',
    extras_require={
        'test': [
            'pytest',
        ],
    },
    entry_points={
        'console_scripts': [
            'arm_state_bridge = arduinobot_arm_bridge.arm_state_bridge:main',
        ],
    },
)
