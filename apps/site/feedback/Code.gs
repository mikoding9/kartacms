/**
 * Receives the website's feedback form and writes it to the spreadsheet that this script
 * belongs to. Steps to set it up: README.md beside this file.
 *
 * The address of this script is public, so nothing that arrives is trusted.
 */
const SHEET = "Feedback";
const MAX_MESSAGE = 4000;
const MAX_EMAIL = 200;
/** The address of a page of the documentation, on this website. */
const PAGE = /^\/docs\/[a-z0-9/-]{0,200}$/;
/** Stops a flood; real feedback stays far below it. */
const MAX_PER_DAY = 100;
/** The page promises 4 months. */
const KEEP_MONTHS = 4;
/** What the page offers, and what the sheet says. */
const TYPES = {
  missing: "Missing",
  broken: "Broken",
  unclear: "Unclear",
  question: "Question",
  made: "Made with Karta",
  other: "Other",
};

/** Run once by hand, and again after a change here: makes the sheet and the daily clean-up. */
function setup() {
  feedbackSheet();
  for (const trigger of ScriptApp.getProjectTriggers()) {
    if (trigger.getHandlerFunction() === "deleteOld") ScriptApp.deleteTrigger(trigger);
  }
  ScriptApp.newTrigger("deleteOld").timeBased().everyDays(1).atHour(3).create();
}

function doPost(event) {
  const lock = LockService.getScriptLock();
  try {
    const entry = readEntry(event);
    if (entry === null) return answer({ ok: false, error: "invalid" });
    // A program filled in the hidden field: let it think that it worked.
    if (entry.trap) return answer({ ok: true });
    lock.waitLock(20000);
    if (!countToday()) return answer({ ok: false, error: "full" });
    feedbackSheet().appendRow([
      new Date(),
      entry.type,
      asText(entry.message),
      asText(entry.email),
      asText(entry.page),
    ]);
    SpreadsheetApp.flush();
    return answer({ ok: true });
  } catch (error) {
    console.error(error);
    return answer({ ok: false, error: "failed" });
  } finally {
    lock.releaseLock();
  }
}

function readEntry(event) {
  let body;
  try {
    body = JSON.parse(event.postData.contents);
  } catch (_error) {
    return null;
  }
  if (body === null || typeof body !== "object") return null;
  const { type, message, email = "", page = "", website = "" } = body;
  if (typeof message !== "string" || typeof email !== "string") return null;
  if (typeof type !== "string" || !Object.hasOwn(TYPES, type)) return null;
  if (typeof page !== "string" || (page !== "" && !PAGE.test(page))) return null;
  const text = message.trim();
  const address = email.trim();
  if (text === "" || text.length > MAX_MESSAGE || address.length > MAX_EMAIL) return null;
  if (address !== "" && !/^[^\s@]+@[^\s@]+$/.test(address)) return null;
  return { type: TYPES[type], message: text, email: address, page, trap: website !== "" };
}

/** The apostrophe makes it text: "=IMPORTXML(…)" would run as a formula otherwise. */
function asText(value) {
  return value === "" ? "" : `'${value}`;
}

function countToday() {
  const properties = PropertiesService.getScriptProperties();
  const today = Utilities.formatDate(new Date(), "UTC", "yyyy-MM-dd");
  const [day, count] = (properties.getProperty("today") || "").split(" ");
  const next = day === today ? Number(count) + 1 : 1;
  if (next > MAX_PER_DAY) return false;
  properties.setProperty("today", `${today} ${next}`);
  return true;
}

/** Every day: deletes the rows that are older than the page promises. */
function deleteOld() {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = feedbackSheet();
    const limit = new Date();
    limit.setMonth(limit.getMonth() - KEEP_MONTHS);
    for (let row = sheet.getLastRow(); row > 1; row--) {
      const time = sheet.getRange(row, 1).getValue();
      if (time instanceof Date && time < limit) sheet.deleteRow(row);
    }
  } finally {
    lock.releaseLock();
  }
}

function feedbackSheet() {
  const file = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = file.getSheetByName(SHEET);
  if (sheet === null) {
    sheet = file.insertSheet(SHEET);
    sheet.appendRow(["Time", "Type", "Message", "Email", "Page"]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function answer(body) {
  return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(
    ContentService.MimeType.JSON,
  );
}
