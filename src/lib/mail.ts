import nodemailer, { type Transporter } from "nodemailer";

/**
 * Sending email from an existing Gmail / Google Workspace account over SMTP with an App Password
 * (the account needs 2-step verification; Google → Security → App passwords). Free; Gmail allows
 * about 500 recipients a day, Workspace about 2,000.
 *
 *   SMTP_USER   the account, e.g. info@versionsystems.com (also the sender address)
 *   SMTP_PASS   its 16-letter App Password (secret)
 *   SMTP_HOST   optional, default smtp.gmail.com (port 465, TLS)
 *
 * Unset = sending is off; nothing else changes.
 */

export class MailError extends Error {
  constructor(
    message: string,
    /** False when retrying can't help (not set up, wrong password, bad address). */
    readonly retry: boolean,
    /** True when the connection broke AFTER the message was handed over: it may have arrived, so it is never sent again on its own. */
    readonly maybeSent = false,
  ) {
    super(message);
  }
}

const isAddress = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

/** The sending account, or null when email isn't set up. */
export function mailFrom(): string | null {
  const v = process.env.SMTP_USER?.trim();
  return v && isAddress(v) ? v : null;
}

const pass = () => process.env.SMTP_PASS?.replace(/\s+/g, "") || null;

export const mailReady = () => !!mailFrom() && !!pass();

let transport: { key: string; t: Transporter } | null = null;

function transporter(): Transporter {
  const user = mailFrom();
  const pw = pass();
  if (!user || !pw) throw new MailError("Email isn't set up (SMTP_USER / SMTP_PASS)", false);
  const host = process.env.SMTP_HOST?.trim() || "smtp.gmail.com";
  const key = `${host}|${user}`;
  if (transport?.key !== key) {
    transport = {
      key,
      t: nodemailer.createTransport({ host, port: 465, secure: true, auth: { user, pass: pw }, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000 }),
    };
  }
  return transport.t;
}

export interface Mail {
  /** Visible "To" (usually the sender itself; the list goes in bcc so nobody sees the others). */
  to: string[];
  bcc?: string[];
  subject: string;
  html: string;
  text: string;
  fromName?: string;
}

/** Sends one email (plain text + HTML). Throws MailError. */
export async function sendMail(m: Mail): Promise<void> {
  const from = mailFrom();
  try {
    await transporter().sendMail({
      from: { name: m.fromName ?? "FactoTasks", address: from! },
      to: m.to,
      bcc: m.bcc?.length ? m.bcc : undefined,
      subject: m.subject,
      text: m.text,
      html: m.html,
    });
  } catch (e) {
    if (e instanceof MailError) throw e;
    const err = e as { code?: string; command?: string; responseCode?: number; message?: string };
    // 535 / EAUTH: wrong user or App Password — no retry helps. 5xx on a recipient: a bad address.
    if (err.code === "EAUTH" || err.responseCode === 535) {
      transport = null;
      throw new MailError("The mail account refused the sign-in: check SMTP_USER and the App Password", false);
    }
    // The server answered with an error, or it failed before the message went over (connecting,
    // signing in, naming sender / recipients): surely not delivered. A connection that dropped or
    // timed out without an answer once the message was on its way: it may have been delivered.
    const answered = typeof err.responseCode === "number";
    const beforeMessage = /^(CONN|EHLO|HELO|STARTTLS|AUTH|MAIL|RCPT)/i.test(err.command ?? "") || ["EDNS", "EENVELOPE", "ECONFIG"].includes(err.code ?? "");
    if (!answered && !beforeMessage) {
      transport = null;
      throw new MailError("The mail server stopped answering after the email was handed over, so it may have arrived. It won't be sent again on its own: check an inbox on the list before using Send again", false, true);
    }
    const permanent = answered && err.responseCode! >= 500 && err.responseCode !== 554;
    throw new MailError(`The email couldn't be sent (${err.message ?? "unknown error"})`, !permanent);
  }
}
