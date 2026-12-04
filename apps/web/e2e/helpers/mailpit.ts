interface MailpitAddress {
  Address: string;
}

interface MailpitMessageSummary {
  ID: string;
  Subject: string;
  To: MailpitAddress[];
  Created: string;
}

interface MailpitMessagesResponse {
  messages: MailpitMessageSummary[];
}

interface MailpitMessageDetail {
  ID: string;
  Text: string;
  HTML: string;
}

function getMailpitUrl(): string {
  return (process.env.MAILPIT_API_URL ?? 'http://127.0.0.1:18025').replace(/\/+$/, '');
}

/**
 * Waits for the newest message to `recipientEmail` whose subject contains `subjectIncludes`, and
 * returns the first link in its text body. Mailpit lists messages newest first.
 */
export async function waitForEmailLink(
  recipientEmail: string,
  subjectIncludes: string,
): Promise<string> {
  const normalizedRecipient = recipientEmail.trim().toLowerCase();
  const baseUrl = getMailpitUrl();
  const deadline = Date.now() + 20_000;

  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/api/v1/messages`);
    if (response.ok) {
      const payload = (await response.json()) as MailpitMessagesResponse;
      const matching = payload.messages.find(
        (message) =>
          message.Subject.includes(subjectIncludes) &&
          message.To.some((addr) => addr.Address.toLowerCase() === normalizedRecipient),
      );

      if (matching) {
        const detailResponse = await fetch(`${baseUrl}/api/v1/message/${matching.ID}`);
        if (detailResponse.ok) {
          const detail = (await detailResponse.json()) as MailpitMessageDetail;
          const match = detail.Text.match(/https?:\/\/\S+/);
          if (match?.[0]) {
            return match[0];
          }
        }
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(`Timed out waiting for a "${subjectIncludes}" email to ${recipientEmail}`);
}

export function waitForVerificationLink(recipientEmail: string): Promise<string> {
  return waitForEmailLink(recipientEmail, 'Verify your Alias email address');
}

export function waitForPasswordResetLink(recipientEmail: string): Promise<string> {
  return waitForEmailLink(recipientEmail, 'Reset your Alias password');
}

/** Number of messages Mailpit holds for this recipient. */
export async function countMessagesTo(recipientEmail: string): Promise<number> {
  const response = await fetch(
    `${getMailpitUrl()}/api/v1/search?query=${encodeURIComponent(`to:"${recipientEmail}"`)}`,
  );
  const payload = (await response.json()) as { messages_count: number };
  return payload.messages_count;
}
