import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { sessionStoreDb, dataDb, sessionStateDir, UNTITLED_TITLE, DATA_ORIGIN } from "./paths.mjs";

const MIN_CHARS = 40;

// Source locations, overridable for isolated testing.
export function resolveSourcePaths() {
  return {
    sessionStore: process.env.SESSION_SEARCH_SESSION_STORE_DB || sessionStoreDb,
    data: process.env.SESSION_SEARCH_DATA_DB || dataDb,
    stateDir: process.env.SESSION_SEARCH_STATE_DIR || sessionStateDir,
  };
}

function openReadOnly(path, failures) {
  try {
    if (!existsSync(path)) return null; // absent source, not a failure
    return new DatabaseSync(path, { readOnly: true });
  } catch (err) {
    failures.push({ source: path, reason: `unopenable: ${err.message}` });
    return null;
  }
}

function dataDbTitles(failures, paths) {
  const titles = new Map();
  const db = openReadOnly(paths.data, failures);
  if (!db) return { titles, available: false };
  try {
    const hasSessions = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE name = 'sessions'")
      .get();
    if (!hasSessions) {
      failures.push({ source: paths.data, reason: "missing table 'sessions'" });
      return { titles, available: false };
    }
    for (const row of db
      .prepare("SELECT id, title, created_at FROM sessions")
      .all()) {
      titles.set(row.id, {
        title: row.title || UNTITLED_TITLE,
        date: row.created_at || null,
      });
    }
  } catch (err) {
    failures.push({ source: paths.data, reason: `titles unreadable: ${err.message}` });
    return { titles, available: false };
  } finally {
    db.close();
  }
  return { titles, available: true };
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b.text === "string" ? b.text : ""))
      .join("\n");
  }
  return "";
}

function readEventsDocs(titles, failures, paths) {
  const docs = [];
  if (!existsSync(paths.stateDir)) return docs; // absent source, not a failure
  let dirs = [];
  try {
    dirs = readdirSync(paths.stateDir, { withFileTypes: true });
  } catch (err) {
    failures.push({ source: paths.stateDir, reason: `unreadable: ${err.message}`, code: "unreadable" });
    return docs;
  }
  for (const dir of dirs) {
    if (!dir.isDirectory() || dir.name.startsWith(".")) continue;
    const sessionId = dir.name;
    const eventsPath = join(paths.stateDir, sessionId, "events.jsonl");
    let fallbackDate = null;
    try {
      fallbackDate = statSync(eventsPath).mtime.toISOString();
    } catch (err) {
      if (err.code === "ENOENT") continue; // absent events file, not a failure
      // Record the failure but still attempt the read below: a stat
      // failure (e.g. permissions on stat) need not mean unreadable content.
      failures.push({ source: eventsPath, reason: `unreadable: ${err.message}`, code: "unreadable" });
    }
    const info = titles.get(sessionId) || {};
    const title = info.title || UNTITLED_TITLE;
    const date = info.date || fallbackDate;
    let raw;
    try {
      raw = readFileSync(eventsPath, "utf8");
    } catch (err) {
      failures.push({ source: eventsPath, reason: `unreadable: ${err.message}`, code: "unreadable" });
      continue;
    }
    let badLines = 0;
    const lines = raw.split("\n");
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        // A truncated final line (crash mid-append) is expected noise, not a
        // corrupt source: skip it silently so the warning stays meaningful.
        const isTruncatedTail = li === lines.length - 1 && !raw.endsWith("\n");
        if (!isTruncatedTail) badLines++;
        continue;
      }
      let sourceType = null;
      if (event.type === "user.message") sourceType = "user-message";
      else if (event.type === "assistant.message")
        sourceType = "assistant-message";
      if (!sourceType) continue;
      const text = messageText(event.data && event.data.content).trim();
      if (text.length < MIN_CHARS) continue;
      const sourceId =
        (event.data && event.data.messageId) || event.id || "unknown";
      docs.push({ sessionId, title, date, sourceType, sourceId, text, origin: DATA_ORIGIN });
    }
    if (badLines > 0) {
      failures.push({ source: eventsPath, reason: `${badLines} malformed line${badLines === 1 ? "" : "s"} skipped` });
    }
  }
  return docs;
}

function readSessionStoreDocs(failures, paths) {
  const docs = [];
  const storeDbAbsent = !existsSync(paths.sessionStore);
  const db = openReadOnly(paths.sessionStore, failures);
  // Present-but-unopenable counts as a read failure for every table;
  // a merely absent file does not (the index converges instead of carrying).
  if (!db) return { docs, storeDbAbsent, storeReadable: false, sessionsReadable: false, checkpointsReadable: false, sessionsReadFailed: !storeDbAbsent, turnsReadFailed: !storeDbAbsent };
  let sessionsReadable = false;
  let storeReadable = true;
  let checkpointsReadable = true;
  let sessionsReadFailed = false;
  let turnsReadFailed = false;
  try {
    const summaries = new Map();
    // Probes run inline inside the try so probe errors surface as read
    // failures instead of being misreported as a missing table.
    try {
      const hasSessions = db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE name = 'sessions'")
        .get();
      if (!hasSessions) {
        storeReadable = false;
        failures.push({ source: paths.sessionStore, reason: "missing table 'sessions'" });
      } else {
        for (const row of db
          .prepare("SELECT id, summary, created_at FROM sessions")
          .all()) {
          summaries.set(row.id, {
            title: row.summary || UNTITLED_TITLE,
            date: row.created_at || null,
          });
          const text = (row.summary || "").trim();
          if (text.length >= MIN_CHARS) {
            docs.push({
              sessionId: row.id,
              title: text.slice(0, 120),
              date: row.created_at || null,
              sourceType: "summary",
              sourceId: "summary",
              text,
            });
          }
        }
        sessionsReadable = true;
      }
    } catch (err) {
      storeReadable = false;
      sessionsReadFailed = true;
      failures.push({
        source: paths.sessionStore,
        reason: `sessions unreadable: ${err.message}`,
      });
    }
    try {
      const hasTurns = db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE name = 'turns'")
        .get();
      if (!hasTurns) {
        storeReadable = false;
        failures.push({ source: paths.sessionStore, reason: "missing table 'turns'" });
      } else {
        for (const row of db
          .prepare(
            "SELECT session_id, turn_index, user_message, assistant_response, timestamp FROM turns"
          )
          .all()) {
          const info = summaries.get(row.session_id) || {};
          const title = info.title || UNTITLED_TITLE;
          const date = row.timestamp || info.date || null;
          for (const [sourceType, text] of [
            ["user-message", row.user_message],
            ["assistant-message", row.assistant_response],
          ]) {
            const clean = (text || "").trim();
            if (clean.length < MIN_CHARS) continue;
            docs.push({
              sessionId: row.session_id,
              title,
              date,
              sourceType,
              sourceId: `turn-${row.turn_index}`,
              text: clean,
            });
          }
        }
      }
    } catch (err) {
      storeReadable = false;
      turnsReadFailed = true;
      failures.push({
        source: paths.sessionStore,
        reason: `turns unreadable: ${err.message}`,
      });
    }
    // Checkpoints are optional: an older store may not have the table, so a
    // missing table is skipped quietly. Any other read problem is a failure,
    // including the probe itself.
    try {
      const hasCheckpoints = db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'checkpoints'")
        .get();
      if (hasCheckpoints) {
        for (const row of db
          .prepare(
            "SELECT session_id, checkpoint_number, title, overview, history, work_done, technical_details, next_steps, created_at FROM checkpoints ORDER BY session_id, checkpoint_number"
          )
          .all()) {
          const info = summaries.get(row.session_id) || {};
          const title = info.title || UNTITLED_TITLE;
          const date = row.created_at || info.date || null;
          for (const [sourceType, text] of [
            ["checkpoint-title", row.title],
            ["checkpoint-overview", row.overview],
            ["checkpoint-history", row.history],
            ["checkpoint-work-done", row.work_done],
            ["checkpoint-technical", row.technical_details],
            ["checkpoint-next-steps", row.next_steps],
          ]) {
            const clean = (text || "").trim();
            if (clean.length < MIN_CHARS) continue;
            docs.push({
              sessionId: row.session_id,
              title,
              date,
              sourceType,
              sourceId: `checkpoint-${row.checkpoint_number}`,
              text: clean,
            });
          }
        }
      }
    } catch (err) {
      storeReadable = false;
      checkpointsReadable = false;
      failures.push({
        source: paths.sessionStore,
        reason: `checkpoints unreadable: ${err.message}`,
      });
    }
  } finally {
    db.close();
  }
  return {
    docs,
    sessionsReadable,
    sessionsReadFailed,
    turnsReadFailed,
    checkpointsReadable,
    storeDbAbsent,
    storeReadable,
  };
}

export function readAllDocsWithFailures() {
  const failures = [];
  const paths = resolveSourcePaths();
  const { titles, available: titleSourceAvailable } = dataDbTitles(failures, paths);
  const {
    docs: storeDocs,
    sessionsReadable,
    sessionsReadFailed,
    turnsReadFailed,
    checkpointsReadable,
    storeDbAbsent,
    storeReadable,
  } = readSessionStoreDocs(failures, paths);
  const docs = [...storeDocs, ...readEventsDocs(titles, failures, paths)];
  const seen = new Set();
  const unique = [];
  for (const doc of docs) {
    const digest = createHash("sha1").update(doc.text, "utf8").digest("hex");
    const dedupeKey = `${doc.sessionId}\n${digest}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    unique.push(doc);
  }
  return {
    docs: unique,
    failures,
    titleSourceAvailable,
    sessionsReadable,
    sessionsReadFailed,
    turnsReadFailed,
    checkpointsReadable,
    storeDbAbsent,
    storeReadable,
  };
}
