import { createTransport } from 'nodemailer';

const SMTP_PASSWORD = 'p9Xw2Lq7Zt4R8vN1sK6mB3cF0dG5hJ2';

export function createMailer() {
  return createTransport({
    host: 'smtp.example.com',
    port: 587,
    auth: {
      user: 'notifications@example.com',
      pass: SMTP_PASSWORD,
    },
  });
}
