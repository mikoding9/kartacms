/**
 * The messages Karta sends (D-120): plain text, with a minimal inline-styled
 * HTML version of the same words. Every interpolated value is escaped in the
 * HTML. Links are the ones the admin sees (`LinkJson.url`), built from the
 * public app URL.
 */
import { APP_NAME } from "../brand.js";

export interface MailContent {
  subject: string;
  text: string;
  html: string;
}

export interface InviteMail {
  /** The admin who made the link; undefined when the user asked for it themselves. */
  invitedBy?: string | undefined;
  url: string;
  expiresAt: Date;
}

export interface ResetMail {
  url: string;
  expiresAt: Date;
}

/** "2026-12-29 14:05 UTC". */
export function utcDate(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function inviteMail({ invitedBy, url, expiresAt }: InviteMail): MailContent {
  const opening = invitedBy
    ? `${invitedBy} invited you to ${APP_NAME}.`
    : `You're invited to ${APP_NAME}.`;
  const action = "Set your password";
  const paragraphs = [
    opening,
    "Open this link to set your password:",
    `The link works once and expires on ${utcDate(expiresAt)}.`,
    "If you didn't expect this, ignore this email.",
  ];
  return {
    subject: `You're invited to ${APP_NAME}`,
    text: textOf(paragraphs, url),
    html: htmlOf(paragraphs, url, action),
  };
}

export function resetMail({ url, expiresAt }: ResetMail): MailContent {
  const paragraphs = [
    `Someone asked to reset the password of your ${APP_NAME} account.`,
    "Open this link to set a new password:",
    `The link works once and expires on ${utcDate(expiresAt)}.`,
    "If you didn't ask for this, ignore this email; your password stays the same.",
  ];
  return {
    subject: `Reset your ${APP_NAME} password`,
    text: textOf(paragraphs, url),
    html: htmlOf(paragraphs, url, "Set a new password"),
  };
}

/** The first two paragraphs, the link, the rest, then the signature. */
function textOf(paragraphs: string[], url: string): string {
  const [first, second, ...rest] = paragraphs;
  return [first, `${second}\n${url}`, ...rest, `— ${APP_NAME}`].join("\n\n").concat("\n");
}

const P =
  "margin:0 0 16px;font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1f2937";
const BUTTON =
  "display:inline-block;padding:10px 18px;border-radius:6px;background:#2563eb;color:#ffffff;text-decoration:none;font:600 15px/1.2 system-ui,-apple-system,Segoe UI,Roboto,sans-serif";
const SMALL =
  "margin:0 0 16px;font:13px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#6b7280;word-break:break-all";

function htmlOf(paragraphs: string[], url: string, action: string): string {
  const [first, , ...rest] = paragraphs;
  const href = escapeHtml(url);
  const body = [
    `<p style="${P}">${escapeHtml(first ?? "")}</p>`,
    `<p style="${P}"><a href="${href}" style="${BUTTON}">${escapeHtml(action)}</a></p>`,
    `<p style="${SMALL}">Or copy this link: <a href="${href}" style="color:#2563eb">${href}</a></p>`,
    ...rest.map((p) => `<p style="${P}">${escapeHtml(p)}</p>`),
    `<p style="${SMALL}">— ${escapeHtml(APP_NAME)}</p>`,
  ].join("\n");
  return `<!DOCTYPE html>\n<html><body style="margin:0;padding:24px;background:#ffffff">\n<div style="max-width:560px">\n${body}\n</div>\n</body></html>\n`;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
