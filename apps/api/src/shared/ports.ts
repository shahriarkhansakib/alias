export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface MailerPort {
  sendEmail(message: EmailMessage): Promise<void>;
}
