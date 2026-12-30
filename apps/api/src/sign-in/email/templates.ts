/**
 * Fixed templates for transactional emails sent by Sync.
 * No sign-in links, no tracking pixels, no account balances, wallet addresses or usernames.
 */

import type { PasskeyNotice } from "@sync-stellar/identity";
import { codePicture, stillPicture } from "./picture.ts";
import type { InlineImage } from "./provider.ts";

export type CloseNotice = "CLOSE_ASKED" | "CLOSE_TOMORROW" | "CLOSE_CANCELLED" | "CLOSE_REFUSED" | "CLOSE_DONE";
export type OutboxTemplate = "CODE" | "METHOD_ADDED" | "METHOD_REMOVED" | "EMAIL_CHANGED" | PasskeyNotice | CloseNotice;

export interface RenderedEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  /** The picture the HTML shows. Empty when it could not be made: the email still goes, complete in words. */
  readonly images: readonly InlineImage[];
}

// The markup is the approved design. What looks odd in it is there for particular mail programs; keep it as it is.
const FONT = "Geist,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const TEXT = "#f2f3f5";
const MUTED = "#a2a4ab";
const FAINT = "#85878e";
const BG = "#000000";
const BLACK = `background-color:${BG};background-image:linear-gradient(${BG},${BG});`;
const NO_SELECT = "-webkit-user-select:none;user-select:none;";
const FILLER = "&#847;&zwnj;&nbsp;".repeat(60);

/** Two layers that turn white text back after Gmail's iOS app has inverted it. */
const hold = (inner: string): string => `<div class="gs"><div class="gd">${inner}</div></div>`;

const para = (text: string, size: number, lineHeight: number, color = TEXT, cls = "t", extra = "", weight = 400): string =>
  `<p class="${cls}" style="margin:0;font-family:${FONT};font-size:${size}px;line-height:${lineHeight}px;font-weight:${weight};color:${color};${extra}">${text}</p>`;

const row = (inner: string, padding: string): string =>
  `<tr><td align="center" style="padding:${padding};text-align:center;">${inner}</td></tr>\n`;

const picture = (cid: string, size: number, alt: string, altLine: number): string =>
  `<img src="cid:${cid}" width="${size}" height="${size}" alt="${alt}" style="display:block;margin:0 auto;border:0;outline:none;width:${size}px;height:${size}px;max-width:100%;${BLACK}font-family:${FONT};font-size:13px;line-height:${altLine}px;color:${FAINT};text-align:center;">`;

const page = (title: string, preview: string, rows: string): string => `<!DOCTYPE html>
<html lang="en" dir="ltr" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no,date=no,address=no,email=no,url=no">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${title}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
<style>
:root{color-scheme:light dark;supported-color-schemes:light dark}
body{margin:0;padding:0;width:100%;background:${BG};-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}
a[x-apple-data-detectors]{color:inherit!important;text-decoration:none!important}
u + .body .gs{background:#000;mix-blend-mode:screen}
u + .body .gd{background:#000;mix-blend-mode:difference}
[data-ogsc] .t{color:${TEXT}!important}
[data-ogsc] .m{color:${MUTED}!important}
[data-ogsc] .f{color:${FAINT}!important}
[data-ogsb] .k{background-color:${BG}!important}
</style>
</head>
<body class="body k" bgcolor="${BG}" style="margin:0;padding:0;${BLACK}">
<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;color:${BG};">${preview}${FILLER}</div>
<table role="presentation" class="k" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${BG}" style="width:100%;${BLACK}">
<tr><td align="center" style="padding:0;">
<!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;">
${rows}</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>
`;

const WORD = row(hold(para("Sync", 17, 22, TEXT, "t", "letter-spacing:-.2px;", 600)), "32px 16px 0");

/** Without the picture its row is left out, so no broken frame is shown. */
function codeHtml(subject: string, code: string, pictured: boolean): string {
  const orb = pictured
    ? `<tr><td align="center" style="padding:4px 0 0;text-align:center;${NO_SELECT}">${picture("sync-code", 320, "Your code is in the text below", 40)
      .replace('style="', `draggable="false" style="${NO_SELECT}-webkit-user-drag:none;pointer-events:none;`)}</td></tr>\n`
    : "";
  // The six digits are the only thing in their cell, so selecting them takes them and nothing else.
  const digits = hold(para(code, 24, 32, TEXT, "t", "letter-spacing:3px;-webkit-user-select:all;user-select:all;", 500));
  return page(subject, "It works for 5 minutes. Enter it only in Sync, where you asked for it.",
    WORD + orb
    + row(hold(para("Enter it in Sync, where you asked for it.", 17, 26, TEXT, "t", "text-wrap:balance;") + para("It works for 5 minutes.", 15, 24, MUTED, "m", "padding-top:2px;")), "6px 24px 0")
    + row(hold(para("Or copy it here", 13, 20, FAINT, "f", NO_SELECT)), "28px 24px 0")
    + row(`<table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto;"><tr><td align="center" style="padding:6px 28px;text-align:center;">${digits}</td></tr></table>`, "0")
    + row(hold(para("Not you? Ignore this email.<br>Sync never asks for this code,<br>your passkey or a recovery phrase.<br>No money moves.", 13, 21, FAINT, "f", NO_SELECT)), "34px 24px 40px"));
}

function noticeHtml(notice: Notice, pictured: boolean): string {
  const heading = `<h1 class="t" style="margin:0;font-family:${FONT};font-size:24px;line-height:31px;font-weight:600;letter-spacing:-.3px;color:${TEXT};">${notice.title}</h1>`;
  const body = `<table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto;max-width:340px;"><tr><td style="text-align:center;">${hold(para(notice.line, 16, 25, MUTED, "m", "text-wrap:balance;"))}</td></tr><tr><td style="padding-top:18px;text-align:center;">${hold(para(notice.action, 16, 25, TEXT, "t", "text-wrap:balance;"))}</td></tr></table>`;
  return page(notice.subject, notice.action,
    WORD
    + (pictured ? row(picture("sync-orb-still", 112, "Sync orb", 112), "28px 0 0") : "")
    + row(hold(heading), "20px 24px 0")
    + row(body, "10px 24px 0")
    + row(hold(para(notice.money ?? NO_MONEY, 13, 21, FAINT, "f")), "40px 24px 40px"));
}

interface Notice { readonly subject: string; readonly title: string; readonly line: string; readonly action: string; readonly money?: string }

const NO_MONEY = "No money moves.";
/** A passkey notice may tell its reader to move money, so it speaks only of the change itself. */
const CHANGE_MOVED_NONE = "This change moved no money.";

const NOTICES: Record<Exclude<OutboxTemplate, "CODE">, Notice> = {
  METHOD_ADDED: {
    subject: "A sign-in method was added to Sync",
    title: "Sign-in method added",
    line: "A new way to sign in was added to your Sync account.",
    action: "Not you? Sign in, remove it in account settings, and sign out everywhere.",
  },
  METHOD_REMOVED: {
    subject: "A sign-in method was removed from Sync",
    title: "Sign-in method removed",
    line: "A way to sign in was removed from your Sync account. Your other sessions were ended.",
    action: "Not you? Check your account settings.",
  },
  EMAIL_CHANGED: {
    subject: "Your Sync email address was changed",
    title: "Email address changed",
    line: "The email address on your Sync account was replaced with a new one.",
    action: "Not you? Sign in another way and check your account settings.",
  },
  CLOSE_ASKED: {
    subject: "Your Sync account is set to close",
    title: "Closing in 7 days",
    line: "Someone asked to close your Sync account. It closes in 7 days, and cannot be opened again.",
    action: "Not you? Sign in and choose Keep my account. Then check your passkeys and sign-in methods.",
  },
  CLOSE_TOMORROW: {
    subject: "Your Sync account closes tomorrow",
    title: "Closing tomorrow",
    line: "Your Sync account closes in about a day. After that it cannot be opened again.",
    action: "Want to keep it? Sign in and choose Keep my account.",
  },
  CLOSE_CANCELLED: {
    subject: "Your Sync account stays open",
    title: "Account kept",
    line: "The request to close your Sync account was cancelled.",
    action: "Not you? Sign in and check your passkeys and sign-in methods.",
  },
  CLOSE_REFUSED: {
    subject: "Your Sync account was not closed",
    title: "Not closed",
    line: "Something was still open when the week ended, so nothing was closed.",
    action: "Sign in to see what it is, and ask again when it is done.",
  },
  CLOSE_DONE: {
    subject: "Your Sync account is closed",
    title: "Account closed",
    line: "Your Sync account is closed. Your wallet stays on the Stellar network, but it cannot be signed for here.",
    action: "You can delete the old Sync passkey from your device's password settings.",
  },
  // What each tells its reader to do must be possible on the account page as it is. Replacing a passkey there takes a
  // working one of their own to sign and a new one made on a device that does not hold it.
  PASSKEY_FIRST: {
    subject: "A passkey was made for your Sync account",
    title: "Passkey made",
    line: "The first passkey of your Sync account was made. Whoever holds it can sign for this account.",
    action: "Not you? Do not receive or add money in this account: someone else holds its passkey. Secure your email too.",
    money: CHANGE_MOVED_NONE,
  },
  PASSKEY_ADDED: {
    subject: "A passkey was added to your Sync account",
    title: "Passkey added",
    line: "A passkey was added to your Sync account. It can sign in and approve payments.",
    action: "Not you? Replace it now under Your account, signing with your own passkey. Make the new one on a device or security key that does not hold yours. If no passkey there is yours, do not receive or add money.",
    money: CHANGE_MOVED_NONE,
  },
  PASSKEY_THIRD: {
    subject: "A passkey is being replaced on your Sync account",
    title: "Passkey being replaced",
    line: "A third passkey was added to your Sync account. This is the first of two steps: after the second, an old passkey stops working.",
    action: "Not you? Someone else can use one of your passkeys. Move your money out now with a passkey you still have, and do not receive or add more.",
    money: CHANGE_MOVED_NONE,
  },
  PASSKEY_REMOVED: {
    subject: "A passkey was removed from your Sync account",
    title: "Passkey removed",
    line: "A passkey was removed from your Sync account. It can no longer sign in or approve payments. You were signed out everywhere.",
    action: "Not you? Sign in with a passkey you still have and replace any you do not recognise under Your account. If none of yours works, do not receive or add money.",
    money: CHANGE_MOVED_NONE,
  },
};

export async function renderEmail(template: OutboxTemplate, code?: string): Promise<RenderedEmail> {
  if (template === "CODE") {
    if (!code || !/^[0-9]{6}$/.test(code)) throw new Error("verification code must be six digits");
    const subject = "Your Sync verification code";
    // The first sentence never holds the code, so a preview made from the plain text does not show it.
    const text = `Here is the code you asked for. Enter it only in Sync, where you asked for it. It works for 5 minutes.

${code}

Not you? Ignore this email.
Sync never asks for this code, your passkey or a recovery phrase.
No money moves.
`;
    const picture = await codePicture(code);
    const html = codeHtml(subject, code, picture !== null);
    return { subject, text, html, images: picture ? [{ contentId: "sync-code", filename: "sync.png", content: picture }] : [] };
  }
  const notice = NOTICES[template];
  const text = `${notice.title}\n\n${notice.line}\n\n${notice.action}\n\n${notice.money ?? NO_MONEY}\n`;
  const picture = await stillPicture();
  const html = noticeHtml(notice, picture !== null);
  return { subject: notice.subject, text, html, images: picture ? [{ contentId: "sync-orb-still", filename: "sync.png", content: picture }] : [] };
}
