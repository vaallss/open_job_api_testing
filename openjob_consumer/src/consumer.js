require('dotenv').config();
const amqp = require('amqplib');
const nodemailer = require('nodemailer');
const pool = require('./db/pool');

const queueName = 'application.created';

const startConsumer = async () => {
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

    console.log(`[*] Standalone consumer waiting for messages in queue '${queueName}'`);

    channel.consume(queueName, async (msg) => {
      if (msg !== null) {
        try {
          const payload = JSON.parse(msg.content.toString());
          console.log('[x] Consumer received message:', payload);

          const { application_id } = payload;
          if (!application_id) {
            console.error('Invalid message: application_id is missing');
            channel.ack(msg);
            return;
          }

          // Query application
          const appResult = await pool.query('SELECT * FROM applications WHERE id = $1', [application_id]);
          if (!appResult.rowCount) {
            console.error(`Application not found: ${application_id}`);
            channel.ack(msg);
            return;
          }
          const application = appResult.rows[0];

          // Get applicant
          const applicantResult = await pool.query('SELECT * FROM users WHERE id = $1', [application.user_id]);
          if (!applicantResult.rowCount) {
            console.error(`Applicant not found: ${application.user_id}`);
            channel.ack(msg);
            return;
          }
          const applicant = applicantResult.rows[0];

          // Get job
          const jobResult = await pool.query('SELECT * FROM jobs WHERE id = $1', [application.job_id]);
          if (!jobResult.rowCount) {
            console.error(`Job not found: ${application.job_id}`);
            channel.ack(msg);
            return;
          }
          const job = jobResult.rows[0];

          // Get company owner
          const ownerResult = await pool.query('SELECT * FROM users WHERE id = $1', [job.created_by]);
          if (!ownerResult.rowCount) {
            console.error(`Job owner not found for job: ${job.id}`);
            channel.ack(msg);
            return;
          }
          const owner = ownerResult.rows[0];

          // Send email notification
          const transporter = nodemailer.createTransport({
            host: process.env.MAIL_HOST || '127.0.0.1',
            port: parseInt(process.env.MAIL_PORT || '587', 10),
            auth: {
              user: process.env.MAIL_USER,
              pass: process.env.MAIL_PASSWORD
            }
          });

          // Format Date to YYYY-MM-DD
          const dateObj = new Date(application.created_at || new Date());
          const year = dateObj.getFullYear();
          const month = String(dateObj.getMonth() + 1).padStart(2, '0');
          const day = String(dateObj.getDate()).padStart(2, '0');
          const formattedDate = `${year}-${month}-${day}`;

          const mailOptions = {
            from: process.env.MAIL_USER,
            to: owner.email,
            subject: 'New Job Application Received',
            text: `Hello,

A new application has been submitted.

Applicant Name:
${applicant.name}

Applicant Email:
${applicant.email}

Application Date:
${formattedDate}

Please review the application through OpenJob.

Regards,
OpenJob System`
          };

          const info = await transporter.sendMail(mailOptions);
          console.log('[x] Email notification sent successfully to job owner:', owner.email, info.messageId);

          channel.ack(msg);
        } catch (error) {
          console.error('Failed to process queue message:', error);
          // nack without requeue in case of persistent errors to prevent blocking
          channel.nack(msg, false, false);
        }
      }
    });
  } catch (error) {
    console.error('RabbitMQ consumer setup failed:', error);
    process.exit(1);
  }
};

startConsumer();
