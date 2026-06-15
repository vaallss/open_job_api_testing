const amqp = require('amqplib');

const queueName = 'application.created';

const publishMessage = async (message) => {
  try {
    const protocol = 'amqp';
    const hostname = process.env.RABBITMQ_HOST || '127.0.0.1';
    const port = parseInt(process.env.RABBITMQ_PORT || '5672', 10);
    const username = process.env.RABBITMQ_USER || 'guest';
    const password = process.env.RABBITMQ_PASSWORD || 'guest';

    const connection = await amqp.connect({
      protocol,
      hostname,
      port,
      username,
      password
    });

    const channel = await connection.createChannel();
    await channel.assertQueue(queueName, { durable: true });

    channel.sendToQueue(queueName, Buffer.from(JSON.stringify(message)), {
      persistent: true
    });

    // Close the connection after a small timeout to ensure the buffer is flushed
    setTimeout(() => {
      connection.close().catch(err => console.error('Error closing amqp connection:', err));
    }, 500);
  } catch (error) {
    console.error('Failed to publish message to RabbitMQ:', error);
  }
};

module.exports = { publishMessage };
