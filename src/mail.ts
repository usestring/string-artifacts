import type { Network } from "./network";

/** One notification email to one person, as plain text and as the same text in simple HTML. */
export type Mail = { to: string; subject: string; text: string; html: string; idempotencyKey: string };

/** Sends notification emails: Resend, from MAIL_FROM with RESEND_API_KEY, or whatever another runtime or a test passes as MAILER. */
export type Mailer = { send(mail: Mail): Promise<void> };

/** A send that failed; `permanent` when sending it again would fail the same way. */
export class MailError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean
  ) {
    super(message);
  }
}

const RESEND = "https://api.resend.com/emails";
/** As long as a webhook's send may take, so a stalled one never holds the notify job past its budget. */
const SEND_TIMEOUT_MS = 10_000;

/** Resend's API over fetch, which runs on Workers and Bun alike. Its Idempotency-Key makes a retried send arrive once. */
export function resendMailer(apiKey: string, from: string, send: Network["fetch"]): Mailer {
  return {
    async send(mail) {
      const response = await send(RESEND, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", "idempotency-key": mail.idempotencyKey },
        body: JSON.stringify({ from, to: [mail.to], subject: mail.subject, text: mail.text, html: mail.html }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
      });
      if (response.ok) return;
      const permanent = response.status >= 400 && response.status < 500 && response.status !== 409 && response.status !== 429;
      throw new MailError(`Resend answered ${response.status}: ${(await response.text()).slice(0, 200)}`, permanent);
    }
  };
}
