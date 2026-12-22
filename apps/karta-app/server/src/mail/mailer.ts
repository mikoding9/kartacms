/**
 * Outgoing email (D-120): the only module that imports nodemailer, as the
 * storage module is for s3mini (D-056). One SMTP connection per message, no
 * pool: Karta sends a handful of messages, each with a short timeout.
 */
import { createTransport } from "nodemailer";
import type { MailSettings } from "../config.js";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  /**
   * Sends one message. Rejects with an Error whose message is a short reason
   * for people ("Connection timed out", the server's answer), never credentials.
   */
  send(message: MailMessage): Promise<void>;
}

export interface MailerOptions {
  /** Connection, greeting and socket timeouts, in milliseconds. */
  timeoutMs?: number;
}

export const MAIL_TIMEOUT_MS = 10_000;

/** The mailer for these settings; null when email is off. */
export function createMailer(
  settings: MailSettings | undefined,
  options: MailerOptions = {},
): Mailer | null {
  if (!settings) return null;
  const timeoutMs = options.timeoutMs ?? MAIL_TIMEOUT_MS;
  const transport = createTransport(
    {
      url: settings.smtpUrl,
      connectionTimeout: timeoutMs,
      greetingTimeout: timeoutMs,
      socketTimeout: timeoutMs,
      dnsTimeout: timeoutMs,
    },
    { from: settings.from },
  );
  const secrets = credentialsOf(settings.smtpUrl);
  return {
    async send(message) {
      let timer: NodeJS.Timeout | undefined;
      // A last bound, should a stage have no timeout of its own.
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })),
          timeoutMs * 3,
        );
      });
      try {
        await Promise.race([
          transport.sendMail({
            to: message.to,
            subject: message.subject,
            text: message.text,
            html: message.html,
          }),
          deadline,
        ]);
      } catch (error) {
        throw new Error(describeMailError(error, secrets));
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** The user and password of the URL, decoded and as written, to strip from messages. */
function credentialsOf(smtpUrl: string): string[] {
  const url = new URL(smtpUrl);
  const values = [url.username, url.password];
  for (const v of [url.username, url.password]) {
    try {
      values.push(decodeURIComponent(v));
    } catch {
      // Not valid percent-encoding: the raw value is already listed.
    }
  }
  return [...new Set(values.filter((v) => v.length >= 3))];
}

const MAX_REASON = 200;

/**
 * A short reason for a failed send, for the admin: "Connection timed out",
 * "Connection refused", or the server's answer line. Credentials are removed.
 */
export function describeMailError(error: unknown, secrets: string[] = []): string {
  const e = (error ?? {}) as { code?: unknown; response?: unknown; message?: unknown };
  const code = typeof e.code === "string" ? e.code : undefined;
  const message = typeof e.message === "string" ? e.message : "";
  const response = typeof e.response === "string" ? e.response : undefined;
  let reason: string;
  if (code === "ETIMEDOUT" || /timed? ?out/i.test(message)) reason = "Connection timed out";
  else if (/ECONNREFUSED/.test(message)) reason = "Connection refused";
  else if (code === "EDNS" || /ENOTFOUND|EAI_AGAIN/.test(message)) {
    reason = "The mail server's host name was not found";
  } else if (code === "ETLS" || /certificate|TLS|SSL/i.test(message)) {
    reason = `TLS failed: ${message}`;
  } else if (response) reason = response;
  else if (code === "EAUTH") reason = "The mail server refused the user name or password";
  else if (code === "ECONNECTION" || code === "ESOCKET") {
    reason = "The connection to the mail server failed";
  } else reason = message || "Sending failed";
  // One line, no credentials, short.
  let line = reason.replace(/\s+/g, " ").trim();
  for (const secret of secrets) line = line.split(secret).join("***");
  return line.length > MAX_REASON ? `${line.slice(0, MAX_REASON - 1)}…` : line;
}
