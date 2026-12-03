import rclpy
from rclpy.node import Node 
from std_msgs.msg import String



class SimplerPublisher(Node):
    def __init__(self):
        super().__init__("simpler_publisher")
        self.pub_ = self.create_publisher(String,"chatter",10)
        self.counter_ = 0
        self.frequency_ = 1.0
        self.get_logger().info("Publishing at %d HZ"% self.frequency_)
        self.timer_ = self.create_timer(self.frequency_,self.timercallback)


    def timercallback(self):
        msg = String()
        msg.data = "Hello Ros2- Counter:%d"% self.counter_
        self.pub_.publish(msg)
        self.counter_ +=1


def main():
    rclpy.init()
    simple_publisher = SimplerPublisher()
    rclpy.spin(simple_publisher)
    simple_publisher.destroy_node()
    rclpy.shutdown()


if __name__ == '__main__':
    main()

