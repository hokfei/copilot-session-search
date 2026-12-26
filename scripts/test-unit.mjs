import { searchVectors } from "../lib/search.mjs";
import { saveIndex, loadIndex, assertSafeToPublish, modelFileIdentity, shouldFullReembed, chunksUnchanged, restoreStoredTitles, partialWarningSuffix, formatDoneLine, sweepStaleTempFiles } from "../lib/store.mjs";
import { readAllDocsWithFailures } from "../lib/read.mjs";
import { extRoot, indexBinPath, indexMetaPath, modelName } from "../lib/paths.mjs";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  utimesSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

process.chdir(extRoot);

const failures = [];
function check(name, cond, detail = "") {
  if (cond) console.log(`PASS ${name}`);
  else {
    console.log(`FAIL ${name} ${detail}`);
    failures.push(name);
  }
}

function sha1Of(buf) {
  return createHash("sha1").update(buf).digest("hex");
}

// Safety: real index must never be touched (all save/load use temp via INDEX_*).
const realBinSha0 = existsSync(indexBinPath) ? sha1Of(readFileSync(indexBinPath)) : null;
const realMetaSha0 = existsSync(indexMetaPath) ? sha1Of(readFileSync(indexMetaPath)) : null;

function snapshotEnv(keys) {
  const snap = {};
  for (const k of keys) snap[k] = process.env[k];
  return snap;
}
function restoreEnv(snap) {
  for (const k of Object.keys(snap)) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
}

// ---------------------------------------------------------------- search: capped merge scans full list
{
  const dims = 4;
  const chunks = [];
  const vectors = new Float32Array(27 * dims);
  for (let i = 0; i < 27; i++) {
    const sess = i < 22 ? "A" : "B";
    chunks.push({
      sessionId: sess,
      title: `t${i}`,
      sourceType: "u",
      date: null,
      text: `x${i}`,
    });
    vectors[i * dims] = i < 22 ? 30 - i : 5 - (i - 22);
  }
  let out = [];
  let threw = null;
  try {
    out = searchVectors(vectors, chunks, dims, [1, 0, 0, 0], 5);
  } catch (err) {
    threw = err;
  }
  check("search runs without throw (starvation fixture)", threw === null, threw ? threw.message : "");
  const gotSessions = out.map((r) => r.sessionId).join(",");
  check(
    "search starvation: B appears with limit 5 (22A outscore 5B)",
    out.some((r) => r.sessionId === "B"),
    `got=${gotSessions}`
  );
  check("search starvation: fills to limit 5 (soft-cap refill)", out.length === 5, `got=${out.length}`);
  // Limit 5 with only 2 sessions: diverse first pass yields 4 picks
  // ([30,29,5,4]) and soft-cap refill adds the next-best untaken row
  // (28, A); final sort restores rank order to [30,29,28,5,4].
  check(
    "search starvation: exact session order [A,A,A,B,B]",
    JSON.stringify(out.map((r) => r.sessionId)) === JSON.stringify(["A", "A", "A", "B", "B"]),
    `got=${gotSessions}`
  );
  check(
    "search starvation: exact scores [30,29,28,5,4]",
    JSON.stringify(out.map((r) => r.score)) === JSON.stringify([30, 29, 28, 5, 4]),
    `got=${out.map((r) => r.score).join(",")}`
  );
  const desc5 = out.every((r, i) => i === 0 || out[i - 1].score >= r.score);
  check("search starvation limit 5: scores descend (rank order)", desc5, `scores=${out.map((r) => r.score).join(",")}`);
  // Scores descend whenever no out-of-order refill is needed: limit 4 needs no refill.
  const out4 = searchVectors(vectors, chunks, dims, [1, 0, 0, 0], 4);
  const desc4 = out4.every((r, i) => i === 0 || out4[i - 1].score >= r.score);
  check("search starvation limit 4: scores descend (no refill)", desc4, `scores=${out4.map((r) => r.score).join(",")}`);
  check(
    "search starvation limit 4: exact scores [30,29,5,4]",
    JSON.stringify(out4.map((r) => r.score)) === JSON.stringify([30, 29, 5, 4]),
    `got=${out4.map((r) => r.score).join(",")}`
  );
}

{
  // Single session must still fill to limit via soft-cap refill (cap is 2, limit is 5).
  const dims = 2;
  const chunks = Array.from({ length: 5 }, (_, i) => ({
    sessionId: "ONLY",
    title: `t${i}`,
    sourceType: "u",
    date: null,
    text: `x${i}`,
  }));
  const vectors = new Float32Array(5 * dims);
  for (let i = 0; i < 5; i++) vectors[i * dims] = 10 - i;
  let out = [];
  let threw = null;
  try {
    out = searchVectors(vectors, chunks, dims, [1, 0], 5);
  } catch (err) {
    threw = err;
  }
  check("search refill runs without throw (single session)", threw === null, threw ? threw.message : "");
  check("search soft-cap refill: single session fills to limit 5", out.length === 5, `got=${out.length}`);
  const desc = out.every((r, i) => i === 0 || out[i - 1].score >= r.score);
  check("search soft-cap refill: scores descend", desc, `scores=${out.map((r) => r.score).join(",")}`);
}

// ---------------------------------------------------------------- assertSafeToPublish
{
  let threw = false;
  try {
    assertSafeToPublish({ docsCount: 5, failures: [{ source: "x", reason: "y" }], oldChunks: 10 });
  } catch {
    threw = true;
  }
  check("assertSafeToPublish docsCount>0 returns quietly", threw === false);
}
{
  let msg = "";
  let threw = false;
  try {
    assertSafeToPublish({ docsCount: 0, failures: [], oldChunks: 7 });
  } catch (err) {
    threw = true;
    msg = err.message;
  }
  check(
    "assertSafeToPublish empty over existing throws /empty index over 7/",
    threw && /empty index over 7/.test(msg),
    `message=${JSON.stringify(msg)}`
  );
}
{
  const src = "C:/fake/source.db";
  let msg = "";
  let threw = false;
  try {
    assertSafeToPublish({
      docsCount: 0,
      failures: [{ source: src, reason: "unopenable: boom" }],
      oldChunks: 7,
    });
  } catch (err) {
    threw = true;
    msg = err.message;
  }
  check(
    "assertSafeToPublish empty over existing includes failure source detail",
    threw && msg.includes(src),
    `message=${JSON.stringify(msg)}`
  );
}
{
  let msg = "";
  let threw = false;
  try {
    assertSafeToPublish({ docsCount: 0, failures: [], oldChunks: 0 });
  } catch (err) {
    threw = true;
    msg = err.message;
  }
  check(
    "assertSafeToPublish fresh empty throws /nothing to publish/",
    threw && /nothing to publish/.test(msg),
    `message=${JSON.stringify(msg)}`
  );
}
{
  const src = "C:/fake/other.db";
  let msg = "";
  let threw = false;
  try {
    assertSafeToPublish({
      docsCount: 0,
      failures: [{ source: src, reason: "unreadable: nope" }],
      oldChunks: 0,
    });
  } catch (err) {
    threw = true;
    msg = err.message;
  }
  check(
    "assertSafeToPublish fresh empty with failures includes source detail",
    threw && msg.includes(src) && /nothing to publish/.test(msg),
    `message=${JSON.stringify(msg)}`
  );
}
{
  let msg = "";
  let threw = false;
  let isTypeError = false;
  try {
    assertSafeToPublish();
  } catch (err) {
    threw = true;
    msg = err.message;
    isTypeError = err instanceof TypeError;
  }
  check(
    "assertSafeToPublish() no-arg throws friendly /nothing to publish/",
    threw && !isTypeError && /nothing to publish/.test(msg),
    `message=${JSON.stringify(msg)} isTypeError=${isTypeError}`
  );
}

// ---------------------------------------------------------------- R3 pure helpers (shouldFullReembed/partialWarningSuffix/formatDoneLine)
{
  check("shouldFullReembed null oldMeta → false", shouldFullReembed(null, "10:20") === false);
}
{
  check(
    "shouldFullReembed legacy undefined identity → true",
    shouldFullReembed({ modelIdentity: undefined }, "10:20") === true
  );
}
{
  check(
    "shouldFullReembed matching identity → false",
    shouldFullReembed({ modelIdentity: "10:20" }, "10:20") === false
  );
}
{
  check(
    "shouldFullReembed mismatching identity → true",
    shouldFullReembed({ modelIdentity: "10:20" }, "10:21") === true
  );
}
{
  check(
    "shouldFullReembed old null vs current string → true",
    shouldFullReembed({ modelIdentity: null }, "10:20") === true
  );
}
{
  check(
    "shouldFullReembed old string vs current null → true",
    shouldFullReembed({ modelIdentity: "10:20" }, null) === true
  );
}
{
  check(
    "shouldFullReembed both null → false",
    shouldFullReembed({ modelIdentity: null }, null) === false
  );
}
{
  const oldChunks = [
    { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
  ];
  check(
    "chunksUnchanged identical chunks => true",
    chunksUnchanged(oldChunks, [
      { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
      { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
      { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
    ]) === true
  );
}
{
  const oldChunks = [
    { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
  ];
  check(
    "chunksUnchanged ignores date differences => true",
    chunksUnchanged(oldChunks, [
      { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2025-03-03T00:00:00.000Z" },
      { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2025-04-04T00:00:00.000Z" },
      { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2025-05-05T00:00:00.000Z" },
    ]) === true
  );
}
{
  const oldChunks = [
    { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
  ];
  check(
    "chunksUnchanged title-only change => false",
    chunksUnchanged(oldChunks, [
      { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha renamed", date: "2024-01-01T00:00:00.000Z" },
      { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha renamed", date: "2024-01-01T00:00:00.000Z" },
      { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
    ]) === false
  );
}
{
  const oldChunks = [
    { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
  ];
  check(
    "chunksUnchanged hash change => false",
    chunksUnchanged(oldChunks, [
      { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
      { key: "s1:assistant-message:m2:0", hash: "bbb999", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
      { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
    ]) === false
  );
}
{
  const oldChunks = [
    { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
  ];
  check(
    "chunksUnchanged key change => false",
    chunksUnchanged(oldChunks, [
      { key: "s1:user-message:m1:9", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
      { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
      { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
    ]) === false
  );
}
{
  const oldChunks = [
    { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
  ];
  check(
    "chunksUnchanged extra chunk => false",
    chunksUnchanged(oldChunks, [
      { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
      { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
      { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
      { key: "s3:user-message:m9:0", hash: "ddd444", title: "Gamma title", date: "2024-03-03T00:00:00.000Z" },
    ]) === false
  );
}
{
  const oldChunks = [
    { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
  ];
  check(
    "chunksUnchanged missing chunk => false",
    chunksUnchanged(oldChunks, [
      { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
      { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    ]) === false
  );
}
{
  const oldChunks = [
    { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
  ];
  check(
    "chunksUnchanged order-independent => true",
    chunksUnchanged(oldChunks, [
      { key: "s2:summary:summary:0", hash: "ccc333", title: "Beta summary title here", date: "2024-02-02T00:00:00.000Z" },
      { key: "s1:assistant-message:m2:0", hash: "bbb222", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
      { key: "s1:user-message:m1:0", hash: "aaa111", title: "Alpha title", date: "2024-01-01T00:00:00.000Z" },
    ]) === true
  );
}
{
  check("chunksUnchanged both empty => true", chunksUnchanged([], []) === true);
}
{
  check(
    "chunksUnchanged missing old title vs titled new => false",
    chunksUnchanged(
      [{ key: "k", hash: "h" }],
      [{ key: "k", hash: "h", title: "Now titled" }]
    ) === false
  );
}
{
  check(
    "chunksUnchanged both titleless same key/hash => true",
    chunksUnchanged(
      [{ key: "k", hash: "h" }],
      [{ key: "k", hash: "h" }]
    ) === true
  );
}
{
  check(
    "chunksUnchanged duplicate key replacement => false",
    chunksUnchanged(
      [
        { key: "k1", hash: "h", title: "T" },
        { key: "k2", hash: "h", title: "T" },
      ],
      [
        { key: "k1", hash: "h", title: "T" },
        { key: "k1", hash: "h", title: "T" },
      ]
    ) === false
  );
}
// ---------------------------------------------------------------- restoreStoredTitles
{
  const newChunks = [
    { key: "s1:user-message:mNEW:0", hash: "hx", title: "Untitled session", sessionId: "s1", origin: "data" },
  ];
  const restored = restoreStoredTitles(newChunks, [
    { key: "s1:user-message:m1:0", hash: "h1", title: "Stored title", sessionId: "s1" },
    { key: "s1:assistant-message:m2:0", hash: "h2", title: "Stored title", sessionId: "s1" },
    { key: "s2:user-message:m9:0", hash: "h3", title: "Other session title", sessionId: "s2" },
  ]);
  check(
    "restoreStoredTitles new key keeps placeholder (same session)",
    restored === 0 && newChunks[0].title === "Untitled session",
    `got restored=${JSON.stringify(restored)} title=${JSON.stringify(newChunks[0].title)}`
  );
}
{
  const newChunks = [
    { key: "s1:user-message:m1:0", hash: "h1", title: "Brand new title", sessionId: "s1", sourceType: "user-message", origin: "data" },
  ];
  const restored = restoreStoredTitles(newChunks, [
    { key: "s1:user-message:m1:0", hash: "h1", title: "Stored title", sessionId: "s1", sourceType: "user-message", origin: "data" },
  ]);
  check(
    "restoreStoredTitles leaves real titles unchanged",
    restored === 0 && newChunks[0].title === "Brand new title",
    `got restored=${JSON.stringify(restored)} title=${JSON.stringify(newChunks[0].title)}`
  );
}
{
  const newChunks = [
    { key: "s3:user-message:mNEW:0", hash: "hx", title: "Untitled session", sessionId: "s3", origin: "data" },
  ];
  const restored = restoreStoredTitles(newChunks, [
    { key: "s1:user-message:m1:0", hash: "h1", title: "Stored title", sessionId: "s1" },
    { key: "s1:assistant-message:m2:0", hash: "h2", title: "Stored title", sessionId: "s1" },
    { key: "s2:user-message:m9:0", hash: "h3", title: "Other session title", sessionId: "s2" },
  ]);
  check(
    "restoreStoredTitles no stored title for session keeps placeholder",
    restored === 0 && newChunks[0].title === "Untitled session",
    `got restored=${JSON.stringify(restored)} title=${JSON.stringify(newChunks[0].title)}`
  );
}
{
  const newChunks = [
    { key: "s1:user-message:m1:0", hash: "h1", title: "Untitled session", sessionId: "s1", sourceType: "user-message", origin: "data" },
  ];
  const restored = restoreStoredTitles(newChunks, [
    { key: "s1:user-message:m1:0", hash: "h1", title: "Untitled session", sessionId: "s1", sourceType: "user-message", origin: "data" },
  ]);
  check(
    "restoreStoredTitles ignores placeholder stored titles",
    restored === 0 && newChunks[0].title === "Untitled session",
    `got restored=${JSON.stringify(restored)} title=${JSON.stringify(newChunks[0].title)}`
  );
}
{
  const newChunks = [
    { key: "s2:user-message:m9:0", hash: "hx", title: "Untitled session", sessionId: "s2", origin: "data" },
  ];
  const restored = restoreStoredTitles(newChunks, [
    { key: "s1:user-message:m1:0", hash: "h1", title: "Stored title", sessionId: "s1" },
    { key: "s1:assistant-message:m2:0", hash: "h2", title: "Stored title", sessionId: "s1" },
    { key: "s2:user-message:m9:0", hash: "h3", title: "Other session title", sessionId: "s2" },
  ]);
  check(
    "restoreStoredTitles per-session isolation",
    restored === 1 && newChunks[0].title === "Other session title",
    `got restored=${JSON.stringify(restored)} title=${JSON.stringify(newChunks[0].title)}`
  );
}
{
  const newChunks = [
    { key: "s1:user-message:m1:0", hash: "h2", title: "Untitled session", sessionId: "s1", sourceType: "user-message", origin: "data" },
  ];
  const restored = restoreStoredTitles(newChunks, [
    { key: "s1:summary:summary:0", hash: "h1", title: "Summary title", sessionId: "s1", sourceType: "summary" },
    { key: "s1:user-message:m1:0", hash: "h2", title: "Data title", sessionId: "s1", sourceType: "user-message", origin: "data" },
  ]);
  check(
    "restoreStoredTitles same-key restore uses chunk's own stored title",
    restored === 1 && newChunks[0].title === "Data title",
    `got restored=${JSON.stringify(restored)} title=${JSON.stringify(newChunks[0].title)}`
  );
}
{
  const newChunks = [
    { key: "s1:user-message:mNEW:0", hash: "hx", title: "Untitled session", sessionId: "s1", sourceType: "user-message", origin: "data" },
  ];
  const restored = restoreStoredTitles(newChunks, [
    { key: "s1:summary:summary:0", hash: "h1", title: "Summary title", sessionId: "s1", sourceType: "summary" },
    { key: "s1:user-message:m1:0", hash: "h2", title: "Data title", sessionId: "s1", sourceType: "user-message", origin: "data" },
  ]);
  check(
    "restoreStoredTitles new key keeps placeholder (no cross-key restore)",
    restored === 0 && newChunks[0].title === "Untitled session",
    `got restored=${JSON.stringify(restored)} title=${JSON.stringify(newChunks[0].title)}`
  );
}
{
  const newChunks = [
    { key: "s1:user-message:mNEW:0", hash: "hx", title: "Untitled session", sessionId: "s1", sourceType: "user-message", origin: "data" },
  ];
  const restored = restoreStoredTitles(newChunks, [
    { key: "s1:summary:summary:0", hash: "h1", title: "Summary title", sessionId: "s1", sourceType: "summary" },
  ]);
  check(
    "restoreStoredTitles new key keeps placeholder when only other source stored",
    restored === 0 && newChunks[0].title === "Untitled session",
    `got restored=${JSON.stringify(restored)} title=${JSON.stringify(newChunks[0].title)}`
  );
}
{
  const newChunks = [
    { key: "s1:summary:summary:0", hash: "h1", title: "Untitled session", sessionId: "s1", sourceType: "summary" },
  ];
  const restored = restoreStoredTitles(newChunks, [
    { key: "s1:summary:summary:0", hash: "h1", title: "Old summary title", sessionId: "s1", sourceType: "summary" },
  ]);
  check(
    "restoreStoredTitles does not restore session-store chunks",
    restored === 0 && newChunks[0].title === "Untitled session",
    `got restored=${JSON.stringify(restored)} title=${JSON.stringify(newChunks[0].title)}`
  );
}
{
  const newChunks = [
    { key: "s1:user-message:m1:0", hash: "h1", title: "Untitled session", date: "2025-06-06T00:00:00.000Z", sessionId: "s1", sourceType: "user-message", origin: "data" },
  ];
  const restored = restoreStoredTitles(newChunks, [
    { key: "s1:user-message:m1:0", hash: "h1", title: "Data title", date: "2024-01-01T00:00:00.000Z", sessionId: "s1", sourceType: "user-message", origin: "data" },
  ]);
  check(
    "restoreStoredTitles restores stored date alongside title",
    restored === 1 && newChunks[0].title === "Data title" && newChunks[0].date === "2024-01-01T00:00:00.000Z",
    `got restored=${JSON.stringify(restored)} title=${JSON.stringify(newChunks[0].title)} date=${JSON.stringify(newChunks[0].date)}`
  );
}
{
  const newChunks = [
    { key: "s1:summary:summary:0", hash: "h1", title: "Untitled session", date: "2024-01-03T00:00:00.000Z", sessionId: "s1", sourceType: "summary" },
  ];
  const restored = restoreStoredTitles(newChunks, [
    { key: "s1:summary:summary:0", hash: "h1", title: "Old summary title", date: "2024-01-03T00:00:00.000Z", sessionId: "s1", sourceType: "summary" },
  ], { restoreStoreTitles: true });
  check(
    "restoreStoredTitles restores store chunks when summary source unavailable",
    restored === 1 && newChunks[0].title === "Old summary title",
    `got restored=${JSON.stringify(restored)} title=${JSON.stringify(newChunks[0].title)}`
  );
}
{
  const newChunks = [
    { key: "s1:user-message:turn-0:0", hash: "h1", title: "Untitled session", date: "2024-02-02T00:00:00.000Z", sessionId: "s1", sourceType: "user-message" },
  ];
  const restored = restoreStoredTitles(newChunks, [
    { key: "s1:user-message:turn-0:0", hash: "h1", title: "Stored summary title", date: "2024-01-01T00:00:00.000Z", sessionId: "s1", sourceType: "user-message" },
  ], { restoreStoreTitles: true });
  check(
    "restoreStoredTitles does not overwrite a real store date",
    restored === 1 && newChunks[0].title === "Stored summary title" && newChunks[0].date === "2024-02-02T00:00:00.000Z",
    `got restored=${JSON.stringify(restored)} title=${JSON.stringify(newChunks[0].title)} date=${JSON.stringify(newChunks[0].date)}`
  );
}
{
  const newChunks = [
    { key: "s1:user-message:m1:0", hash: "h1", title: "Untitled session", date: "2025-06-06T00:00:00.000Z", sessionId: "s1", sourceType: "user-message", origin: "data" },
  ];
  const restored = restoreStoredTitles(newChunks, [
    { key: "s1:user-message:m1:0", hash: "h1", title: "Untitled session", date: "2024-01-01T00:00:00.000Z", sessionId: "s1", sourceType: "user-message", origin: "data" },
  ]);
  check(
    "restoreStoredTitles restores date for placeholder-titled stored chunk",
    restored === 0 && newChunks[0].title === "Untitled session" && newChunks[0].date === "2024-01-01T00:00:00.000Z",
    `got restored=${JSON.stringify(restored)} title=${JSON.stringify(newChunks[0].title)} date=${JSON.stringify(newChunks[0].date)}`
  );
}
// ---------------------------------------------------------------- build wiring: title refresh (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-wiring-"));
  const stateDir = join(tmpRoot, "state");
  const sessionDir = join(stateDir, "sess-wire");
  const TEXT = "Wiring fixture user message long enough to be indexed";
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: join(tmpRoot, "no-store.db"),
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "events.jsonl"),
      JSON.stringify({
        type: "user.message",
        id: "e1",
        data: { content: TEXT, messageId: "m1" },
      }) + "\n",
      "utf8"
    );
    const setupDb = new DatabaseSync(dataDbPath);
    try {
      setupDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
      setupDb
        .prepare("INSERT INTO sessions (id, title, created_at) VALUES (?, ?, ?)")
        .run("sess-wire", "Wiring original title", "2024-09-01T00:00:00.000Z");
    } finally {
      setupDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunk = {
      key: "sess-wire:user-message:m1:0",
      hash: createHash("sha1").update(TEXT, "utf8").digest("hex"),
      sessionId: "sess-wire",
      title: "Wiring original title",
      sourceType: "user-message",
      date: "2024-09-01T00:00:00.000Z",
      text: TEXT,
    };
    saveIndex([[1, 0, 0, 0]], [chunk], 4, { name: "no-model.gguf" });

    // Step 1: seeded index matches sources, builder is a no-op (sanity).
    let out = runBuild();
    check(
      "build wiring: seeded index reports nothing changed",
      out.includes("nothing changed"),
      `got=${JSON.stringify(out)}`
    );

    // Step 2: title-only rename in data.db propagates without embedding.
    const renameDb = new DatabaseSync(dataDbPath);
    try {
      renameDb
        .prepare("UPDATE sessions SET title = ? WHERE id = ?")
        .run("Wiring renamed title", "sess-wire");
    } finally {
      renameDb.close();
    }
    out = runBuild();
    check(
      "build wiring: title-only rename reports embed 0",
      out.includes("reuse: 1, embed: 0"),
      `got=${JSON.stringify(out)}`
    );
    const metaAfterRenameTitle = JSON.parse(readFileSync(indexMeta, "utf8")).chunks[0].title;
    check(
      "build wiring: meta shows renamed title",
      metaAfterRenameTitle === "Wiring renamed title",
      `got=${JSON.stringify(metaAfterRenameTitle)} out=${JSON.stringify(out)}`
    );
    check(
      "build wiring: rename build did not fail",
      !out.includes("build failed:"),
      `got=${JSON.stringify(out)}`
    );

    // Step 3: title source outage must not overwrite stored titles.
    unlinkSync(dataDbPath);
    out = runBuild();
    check(
      "build wiring: missing title source leaves index untouched",
      out.includes("nothing changed"),
      `got=${JSON.stringify(out)}`
    );
    const metaAfterOutageTitle = JSON.parse(readFileSync(indexMeta, "utf8")).chunks[0].title;
    check(
      "build wiring: meta title preserved when data.db missing",
      metaAfterOutageTitle === "Wiring renamed title",
      `got=${JSON.stringify(metaAfterOutageTitle)} out=${JSON.stringify(out)}`
    );
    check(
      "build wiring: outage build logs kept stored titles",
      out.includes("kept stored titles for 1 chunk(s): title source unavailable"),
      `got=${JSON.stringify(out)}`
    );

    // Step 4: title source readable but session genuinely absent — the
    // placeholder is legitimate and must publish (no stored-title restore).
    const readableDb = new DatabaseSync(dataDbPath);
    try {
      readableDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      readableDb.close();
    }
    out = runBuild();
    const metaAfterReadableTitle = JSON.parse(readFileSync(indexMeta, "utf8")).chunks[0].title;
    check(
      "build wiring: readable title source republishes placeholder title",
      metaAfterReadableTitle === "Untitled session" && out.includes("wrote index"),
      `got title=${JSON.stringify(metaAfterReadableTitle)} out=${JSON.stringify(out)}`
    );

    // Step 5: title source returns after the outage with the renamed title;
    // the rename must apply again over the placeholder published in Step 4.
    unlinkSync(dataDbPath);
    const restoredDb = new DatabaseSync(dataDbPath);
    try {
      restoredDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
      restoredDb
        .prepare("INSERT INTO sessions (id, title, created_at) VALUES (?, ?, ?)")
        .run("sess-wire", "Wiring renamed title", "2024-09-01T00:00:00.000Z");
    } finally {
      restoredDb.close();
    }
    out = runBuild();
    const metaAfterRestoredTitle = JSON.parse(readFileSync(indexMeta, "utf8")).chunks[0].title;
    check(
      "build wiring: rename applies again after outage",
      metaAfterRestoredTitle === "Wiring renamed title" && out.includes("wrote index"),
      `got title=${JSON.stringify(metaAfterRestoredTitle)} out=${JSON.stringify(out)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build dual-title wiring: per-source stored titles (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-dualtitle-"));
  const stateDir = join(tmpRoot, "state");
  const sessionDir = join(stateDir, "sess-dual");
  const SUMMARY = "Dual summary title text that describes the session work in detail";
  const EVT = "Dual events user message text that is long enough to be indexed here";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "events.jsonl"),
      JSON.stringify({
        type: "user.message",
        id: "e1",
        data: { content: EVT, messageId: "m1" },
      }) + "\n",
      "utf8"
    );
    const storeDb = new DatabaseSync(sessionStorePath);
    try {
      storeDb.exec(
        "CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)"
      );
      storeDb.exec(
        "CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)"
      );
      storeDb
        .prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)")
        .run("sess-dual", SUMMARY, "2024-11-01T00:00:00.000Z");
    } finally {
      storeDb.close();
    }
    const setupDb = new DatabaseSync(dataDbPath);
    try {
      setupDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
      setupDb
        .prepare("INSERT INTO sessions (id, title, created_at) VALUES (?, ?, ?)")
        .run("sess-dual", "Dual data title", "2024-11-01T00:00:00.000Z");
    } finally {
      setupDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-dual:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-dual",
        title: "Untitled session",
        sourceType: "summary",
        date: "2024-11-01T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-dual:user-message:m1:0",
        hash: createHash("sha1").update(EVT, "utf8").digest("hex"),
        sessionId: "sess-dual",
        title: "Dual data title",
        sourceType: "user-message",
        date: "2024-11-01T00:00:00.000Z",
        text: EVT,
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    unlinkSync(dataDbPath);
    const out = runBuild();
    check(
      "build dualtitle: outage build republishes with embed 0",
      out.includes("reuse: 2, embed: 0") && out.includes("wrote index"),
      `got=${JSON.stringify(out)}`
    );
    const metaChunks = JSON.parse(readFileSync(indexMeta, "utf8")).chunks;
    const summaryTitle = metaChunks.find((c) => c.key === "sess-dual:summary:summary:0")?.title;
    const userMessageTitle = metaChunks.find((c) => c.key === "sess-dual:user-message:m1:0")?.title;
    check(
      "build dualtitle: meta titles preserved per source",
      summaryTitle === SUMMARY && userMessageTitle === "Dual data title",
      `got summary title=${JSON.stringify(summaryTitle)} user-message title=${JSON.stringify(userMessageTitle)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build restore-publish wiring: stored title restored on outage republish (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-restorepublish-"));
  const stateDir = join(tmpRoot, "state");
  const sessionDir = join(stateDir, "sess-rp");
  const SUMMARY = "Restore publish summary text describing the session work";
  const EVT = "Restore publish events message long enough to be indexed";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "events.jsonl"),
      JSON.stringify({
        type: "user.message",
        id: "e1",
        data: { content: EVT, messageId: "m1" },
      }) + "\n",
      "utf8"
    );
    const storeDb = new DatabaseSync(sessionStorePath);
    try {
      storeDb.exec(
        "CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)"
      );
      storeDb.exec(
        "CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)"
      );
      storeDb
        .prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)")
        .run("sess-rp", SUMMARY, "2024-12-01T00:00:00.000Z");
    } finally {
      storeDb.close();
    }
    const setupDb = new DatabaseSync(dataDbPath);
    try {
      setupDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
      setupDb
        .prepare("INSERT INTO sessions (id, title, created_at) VALUES (?, ?, ?)")
        .run("sess-rp", "Restore publish title", "2024-12-01T00:00:00.000Z");
    } finally {
      setupDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-rp:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-rp",
        title: "Untitled session",
        sourceType: "summary",
        date: "2024-12-01T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-rp:user-message:m1:0",
        hash: createHash("sha1").update(EVT, "utf8").digest("hex"),
        sessionId: "sess-rp",
        title: "Restore publish title",
        sourceType: "user-message",
        date: "2024-12-01T00:00:00.000Z",
        text: EVT,
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    unlinkSync(dataDbPath);
    const out = runBuild();
    check(
      "build restorepublish: outage build logs title source unavailable",
      out.includes("WARNING: title source (data.db) unavailable"),
      `got=${JSON.stringify(out)}`
    );
    check(
      "build restorepublish: outage republish embeds 0",
      out.includes("reuse: 2, embed: 0") && out.includes("wrote index"),
      `got=${JSON.stringify(out)}`
    );
    check(
      "build restorepublish: kept stored titles logged once",
      out.split("kept stored titles for").length - 1 === 1,
      `got=${JSON.stringify(out)}`
    );
    const metaChunks = JSON.parse(readFileSync(indexMeta, "utf8")).chunks;
    const summaryTitle = metaChunks.find((c) => c.key === "sess-rp:summary:summary:0")?.title;
    const userMessageTitle = metaChunks.find((c) => c.key === "sess-rp:user-message:m1:0")?.title;
    const userMessageDate = metaChunks.find((c) => c.key === "sess-rp:user-message:m1:0")?.date;
    check(
      "build restorepublish: published meta keeps restored events title",
      userMessageTitle === "Restore publish title",
      `got=${JSON.stringify(userMessageTitle)}`
    );
    check(
      "build restorepublish: published meta keeps stored events date",
      userMessageDate === "2024-12-01T00:00:00.000Z",
      `got=${JSON.stringify(userMessageDate)}`
    );
    check(
      "build restorepublish: published meta has derived summary title",
      summaryTitle === SUMMARY,
      `got=${JSON.stringify(summaryTitle)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build store-restore wiring: stored store title restored on outage republish (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-storerestore-"));
  const stateDir = join(tmpRoot, "state");
  const TURN_USER = "Store restore turn user message long enough to index";
  const TURN_ASST = "Store restore turn assistant response long enough too";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    const storeDb = new DatabaseSync(sessionStorePath);
    try {
      storeDb.exec(
        "CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)"
      );
      storeDb
        .prepare(
          "INSERT INTO turns (session_id, turn_index, user_message, assistant_response, timestamp) VALUES (?, ?, ?, ?, ?)"
        )
        .run("sess-sr", 0, TURN_USER, TURN_ASST, "2024-12-02T00:00:00.000Z");
    } finally {
      storeDb.close();
    }
    const setupDb = new DatabaseSync(dataDbPath);
    try {
      setupDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      setupDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-sr:user-message:turn-0:0",
        hash: createHash("sha1").update(TURN_USER, "utf8").digest("hex"),
        sessionId: "sess-sr",
        title: "Stored summary title",
        sourceType: "user-message",
        date: "2024-12-02T00:00:00.000Z",
        text: TURN_USER,
      },
      {
        key: "sess-sr:assistant-message:turn-0:0",
        hash: createHash("sha1").update(TURN_ASST, "utf8").digest("hex"),
        sessionId: "sess-sr",
        title: "Stored summary title",
        sourceType: "assistant-message",
        date: "2024-12-02T00:00:00.000Z",
        text: TURN_ASST,
      },
      {
        key: "sess-sr:user-message:turn-99:0",
        hash: createHash("sha1").update("ghost seed text for republish trigger", "utf8").digest("hex"),
        origin: "data",
        sessionId: "sess-sr",
        title: "Ghost title",
        sourceType: "user-message",
        date: "2024-12-02T00:00:00.000Z",
        text: "ghost seed text for republish trigger",
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build storerestore: store outage republish embeds 0",
      out.includes("reuse: 2, embed: 0") && out.includes("wrote index"),
      `got=${JSON.stringify(out)}`
    );
    check(
      "build storerestore: kept stored titles logged",
      out.includes("kept stored titles for 2 chunk(s): title source unavailable"),
      `got=${JSON.stringify(out)}`
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    check(
      "build storerestore: published meta keeps stored store titles",
      meta.chunks.length === 2 && meta.chunks.every((c) => c.title === "Stored summary title"),
      `got=${JSON.stringify(meta.chunks.map((c) => c.title))}`
    );
    check(
      "build storerestore: missing sessions table reported",
      out.includes("missing table 'sessions'"),
      `got=${JSON.stringify(out)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build nowarn wiring: no title-source warning without event docs (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-nowarn-"));
  const stateDir = join(tmpRoot, "state");
  const SUMMARY = "Nowarn summary describing the session work in sufficient detail here";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    const storeDb = new DatabaseSync(sessionStorePath);
    try {
      storeDb.exec(
        "CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)"
      );
      storeDb.exec(
        "CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)"
      );
      storeDb
        .prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)")
        .run("sess-nw", SUMMARY, "2024-12-04T00:00:00.000Z");
    } finally {
      storeDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunk = {
      key: "sess-nw:summary:summary:0",
      hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
      sessionId: "sess-nw",
      title: SUMMARY,
      sourceType: "summary",
      date: "2024-12-04T00:00:00.000Z",
      text: SUMMARY,
    };
    saveIndex([[1, 0, 0, 0]], [chunk], 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build nowarn: seeded store-only build reports nothing changed",
      out.includes("nothing changed"),
      out
    );
    check(
      "build nowarn: no title-source warning without event docs",
      !out.includes("WARNING: title source"),
      out
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build summarykeep wiring: summary chunk kept when sessions unreadable (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-summarykeep-"));
  const stateDir = join(tmpRoot, "state");
  const sessionDir = join(stateDir, "sess-sk");
  const SUMMARY = "Summarykeep summary describing the session work in sufficient detail here";
  const TURN_USER = "Summarykeep turn user message long enough to index";
  const TURN_ASST = "Summarykeep turn assistant response long enough too";
  const EVT = "Summarykeep event user message long enough to index here";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "events.jsonl"),
      JSON.stringify({
        type: "user.message",
        id: "e1",
        data: { content: EVT, messageId: "m1" },
      }) + "\n",
      "utf8"
    );
    const storeDb = new DatabaseSync(sessionStorePath);
    try {
      storeDb.exec("CREATE VIEW sessions AS SELECT 1 AS id");
      storeDb.exec(
        "CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)"
      );
      storeDb
        .prepare(
          "INSERT INTO turns (session_id, turn_index, user_message, assistant_response, timestamp) VALUES (?, ?, ?, ?, ?)"
        )
        .run("sess-sk", 0, TURN_USER, TURN_ASST, "2024-12-05T00:00:00.000Z");
    } finally {
      storeDb.close();
    }
    const setupDb = new DatabaseSync(dataDbPath);
    try {
      setupDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
      setupDb
        .prepare("INSERT INTO sessions (id, title, created_at) VALUES (?, ?, ?)")
        .run("sess-sk", "Event title", "2024-12-05T00:00:00.000Z");
    } finally {
      setupDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-sk:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-sk",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-05T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-sk:user-message:turn-0:0",
        hash: createHash("sha1").update(TURN_USER, "utf8").digest("hex"),
        sessionId: "sess-sk",
        title: "Stored summary title",
        sourceType: "user-message",
        date: "2024-12-05T00:00:00.000Z",
        text: TURN_USER,
      },
      {
        key: "sess-sk:assistant-message:turn-0:0",
        hash: createHash("sha1").update(TURN_ASST, "utf8").digest("hex"),
        sessionId: "sess-sk",
        title: "Stored summary title",
        sourceType: "assistant-message",
        date: "2024-12-05T00:00:00.000Z",
        text: TURN_ASST,
      },
      {
        key: "sess-sk:user-message:m1:0",
        hash: createHash("sha1").update(EVT, "utf8").digest("hex"),
        sessionId: "sess-sk",
        title: "Stale event title",
        sourceType: "user-message",
        date: "2024-12-05T00:00:00.000Z",
        text: EVT,
        origin: "data",
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build summarykeep: build republishes with embed 0",
      out.includes("reuse: 4, embed: 0") && out.includes("wrote index"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    const eventsTitle = meta.chunks.find((c) => c.key === "sess-sk:user-message:m1:0")?.title;
    check(
      "build summarykeep: rewritten meta keeps summary and corrects events title",
      gotKeys.includes("sess-sk:summary:summary:0") && eventsTitle === "Event title",
      `got=${JSON.stringify(gotKeys)} eventsTitle=${JSON.stringify(eventsTitle)}`
    );
    check(
      "build summarykeep: kept stored titles logged",
      out.includes("kept stored titles for 2 chunk(s)"),
      out
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build storekeep wiring: store-origin chunks kept when session store unavailable (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-storekeep-"));
  const stateDir = join(tmpRoot, "state");
  const sessionDir = join(stateDir, "sess-sk2");
  const SUMMARY = "Storekeep summary describing the session work in sufficient detail here";
  const TURN_USER = "Storekeep turn user message long enough to index";
  const TECH = "Storekeep checkpoint technical detail long enough to index";
  const EVT = "Storekeep event user message long enough to index here";
  const sessionStorePath = join(tmpRoot, "no-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(sessionStorePath, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "events.jsonl"),
      JSON.stringify({
        type: "user.message",
        id: "e1",
        data: { content: EVT, messageId: "m1" },
      }) + "\n",
      "utf8"
    );
    const setupDb = new DatabaseSync(dataDbPath);
    try {
      setupDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
      setupDb
        .prepare("INSERT INTO sessions (id, title, created_at) VALUES (?, ?, ?)")
        .run("sess-sk2", "Event title", "2024-12-06T00:00:00.000Z");
    } finally {
      setupDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-sk2:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-sk2",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-06T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-sk2:user-message:turn-0:0",
        hash: createHash("sha1").update(TURN_USER, "utf8").digest("hex"),
        sessionId: "sess-sk2",
        title: "Stored summary title",
        sourceType: "user-message",
        date: "2024-12-06T00:00:00.000Z",
        text: TURN_USER,
      },
      {
        key: "sess-sk2:checkpoint-technical:checkpoint-1:0",
        hash: createHash("sha1").update(TECH, "utf8").digest("hex"),
        sessionId: "sess-sk2",
        title: "Stored summary title",
        sourceType: "checkpoint-technical",
        date: "2024-12-06T00:00:00.000Z",
        text: TECH,
      },
      {
        key: "sess-sk2:user-message:m1:0",
        hash: createHash("sha1").update(EVT, "utf8").digest("hex"),
        sessionId: "sess-sk2",
        title: "Stale event title",
        sourceType: "user-message",
        date: "2024-12-06T00:00:00.000Z",
        text: EVT,
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build storekeep: build republishes with embed 0",
      out.includes("reuse: 4, embed: 0") && out.includes("wrote index"),
      out
    );
    check(
      "build storekeep: kept stored chunks logged",
      out.includes("kept stored chunks for 3 chunk(s): session store unavailable"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    const eventsTitle = meta.chunks.find((c) => c.key === "sess-sk2:user-message:m1:0")?.title;
    check(
      "build storekeep: rewritten meta contains all chunks with corrected events title",
      JSON.stringify([...gotKeys].sort()) === JSON.stringify(["sess-sk2:checkpoint-technical:checkpoint-1:0", "sess-sk2:summary:summary:0", "sess-sk2:user-message:m1:0", "sess-sk2:user-message:turn-0:0"]) && eventsTitle === "Event title",
      `got=${JSON.stringify(gotKeys)} eventsTitle=${JSON.stringify(eventsTitle)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build zerodocs wiring: zero derived docs must not publish empty over events-only index (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-zerodocs-"));
  const stateDir = join(tmpRoot, "state");
  const EVT = "Zerodocs event user message long enough to index here";
  const sessionStorePath = join(tmpRoot, "no-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    const setupDb = new DatabaseSync(dataDbPath);
    try {
      setupDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      setupDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-zd:user-message:m1:0",
        hash: createHash("sha1").update(EVT, "utf8").digest("hex"),
        sessionId: "sess-zd",
        title: "Event title",
        sourceType: "user-message",
        date: "2024-12-08T00:00:00.000Z",
        text: EVT,
        origin: "data",
      },
    ];
    saveIndex([[1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build zerodocs: refuses to publish empty over events index",
      out.includes("refusing to publish"),
      out
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build converge wiring: absent session store means source gone, stored chunks must drop (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-converge-"));
  const stateDir = join(tmpRoot, "state");
  const sessionDir = join(stateDir, "sess-cv");
  const SUMMARY = "Converge summary describing the session work in sufficient detail here";
  const EVT = "Converge event user message long enough to index here";
  const sessionStorePath = join(tmpRoot, "no-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "events.jsonl"),
      JSON.stringify({
        type: "user.message",
        id: "e1",
        data: { content: EVT, messageId: "m1" },
      }) + "\n",
      "utf8"
    );
    const setupDb = new DatabaseSync(dataDbPath);
    try {
      setupDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
      setupDb
        .prepare("INSERT INTO sessions (id, title, created_at) VALUES (?, ?, ?)")
        .run("sess-cv", "Event title", "2024-12-08T00:00:00.000Z");
    } finally {
      setupDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-cv:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-cv",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-08T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-cv:user-message:m1:0",
        hash: createHash("sha1").update(EVT, "utf8").digest("hex"),
        sessionId: "sess-cv",
        title: "Event title",
        sourceType: "user-message",
        date: "2024-12-08T00:00:00.000Z",
        text: EVT,
        origin: "data",
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build converge: absent store republishes without stored summary chunk",
      out.includes("reuse: 1, embed: 0") && out.includes("wrote index"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    check(
      "build converge: meta contains only the events chunk",
      JSON.stringify([...gotKeys].sort()) === JSON.stringify(["sess-cv:user-message:m1:0"]),
      `got=${JSON.stringify(gotKeys)}`
    );
    check(
      "build converge: no kept stored chunks log",
      !out.includes("kept stored chunks for"),
      out
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build partialcarry wiring: zero derived docs publish carried store chunks when session store unavailable (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-partialcarry-"));
  const stateDir = join(tmpRoot, "state");
  const SUMMARY = "Partialcarry summary describing the session work in sufficient detail here";
  const TURN_USER = "Partialcarry turn user message long enough to index here now";
  const EVT = "Partialcarry event user message long enough to index here";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(sessionStorePath, { recursive: true });
    const setupDb = new DatabaseSync(dataDbPath);
    try {
      setupDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      setupDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-pc:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-pc",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-13T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-pc:user-message:turn-0:0",
        hash: createHash("sha1").update(TURN_USER, "utf8").digest("hex"),
        sessionId: "sess-pc",
        title: SUMMARY,
        sourceType: "user-message",
        date: "2024-12-13T00:00:00.000Z",
        text: TURN_USER,
      },
      {
        key: "sess-pc:user-message:m1:0",
        hash: createHash("sha1").update(EVT, "utf8").digest("hex"),
        sessionId: "sess-pc",
        title: "Event title",
        sourceType: "user-message",
        date: "2024-12-13T00:00:00.000Z",
        text: EVT,
        origin: "data",
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build partialcarry: zero-doc build publishes carried chunks",
      out.includes("wrote index") && !out.includes("refusing to publish"),
      out
    );
    check(
      "build partialcarry: kept stored chunks logged",
      out.includes("kept stored chunks for 2 chunk(s): session store unavailable"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    check(
      "build partialcarry: meta contains only carried store chunks",
      JSON.stringify([...gotKeys].sort()) === JSON.stringify(["sess-pc:summary:summary:0", "sess-pc:user-message:turn-0:0"]),
      `got=${JSON.stringify(gotKeys)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build zerofail wiring: zero derived docs refuse to publish carried store chunks when events source failed (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-zerofail-"));
  const stateDir = join(tmpRoot, "state");
  const SUMMARY = "Zerofail summary describing the session work in sufficient detail here";
  const TURN_USER = "Zerofail turn user message long enough to index here now";
  const EVT = "Zerofail event user message long enough to index here";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    writeFileSync(stateDir, "not a directory");
    mkdirSync(sessionStorePath, { recursive: true });
    const setupDb = new DatabaseSync(dataDbPath);
    try {
      setupDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      setupDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-zf:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-zf",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-14T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-zf:user-message:turn-0:0",
        hash: createHash("sha1").update(TURN_USER, "utf8").digest("hex"),
        sessionId: "sess-zf",
        title: SUMMARY,
        sourceType: "user-message",
        date: "2024-12-14T00:00:00.000Z",
        text: TURN_USER,
      },
      {
        key: "sess-zf:user-message:m1:0",
        hash: createHash("sha1").update(EVT, "utf8").digest("hex"),
        sessionId: "sess-zf",
        title: "Event title",
        sourceType: "user-message",
        date: "2024-12-14T00:00:00.000Z",
        text: EVT,
        origin: "data",
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build zerofail: refuses to publish when events source failed",
      out.includes("refusing to publish"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    check(
      "build zerofail: meta untouched (all seeded chunks remain)",
      JSON.stringify([...gotKeys].sort()) === JSON.stringify(["sess-zf:summary:summary:0", "sess-zf:user-message:m1:0", "sess-zf:user-message:turn-0:0"]),
      `got=${JSON.stringify(gotKeys)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build zerofail2 wiring: zero derived docs refuse to publish carried store chunks when events file unreadable (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-zerofail2-"));
  const stateDir = join(tmpRoot, "state");
  const SUMMARY = "Zerofail2 summary describing the session work in sufficient detail here";
  const EVT = "Zerofail2 event user message long enough to index here now";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(sessionStorePath, { recursive: true });
    mkdirSync(join(stateDir, "sess-zf2", "events.jsonl"), { recursive: true });
    const setupDb = new DatabaseSync(dataDbPath);
    try {
      setupDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      setupDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-zf2:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-zf2",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-15T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-zf2:user-message:m1:0",
        hash: createHash("sha1").update(EVT, "utf8").digest("hex"),
        sessionId: "sess-zf2",
        title: "Event title",
        sourceType: "user-message",
        date: "2024-12-15T00:00:00.000Z",
        text: EVT,
        origin: "data",
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build zerofail2: refuses to publish when events file unreadable",
      out.includes("refusing to publish"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    check(
      "build zerofail2: meta untouched",
      JSON.stringify([...gotKeys].sort()) === JSON.stringify(["sess-zf2:summary:summary:0", "sess-zf2:user-message:m1:0"]),
      `got=${JSON.stringify(gotKeys)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build eventsloss wiring: events source failed with store docs present refuses to publish (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-eventsloss-"));
  const stateDir = join(tmpRoot, "state");
  const SUMMARY = "Eventsloss summary describing the session work in sufficient detail here";
  const EVT = "Eventsloss event user message long enough to index here now";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    writeFileSync(stateDir, "not a directory");
    const setupStoreDb = new DatabaseSync(sessionStorePath);
    try {
      setupStoreDb.exec(
        "CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)"
      );
      setupStoreDb.exec(
        "CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)"
      );
      setupStoreDb
        .prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)")
        .run("sess-el", SUMMARY, "2024-12-16T00:00:00.000Z");
    } finally {
      setupStoreDb.close();
    }
    const setupDataDb = new DatabaseSync(dataDbPath);
    try {
      setupDataDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      setupDataDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-el:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-el",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-16T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-el:user-message:m1:0",
        hash: createHash("sha1").update(EVT, "utf8").digest("hex"),
        sessionId: "sess-el",
        title: "Event title",
        sourceType: "user-message",
        date: "2024-12-16T00:00:00.000Z",
        text: EVT,
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build eventsloss: refuses to publish when events source failed",
      out.includes("refusing to publish"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    check(
      "build eventsloss: meta untouched",
      JSON.stringify([...gotKeys].sort()) === JSON.stringify(["sess-el:summary:summary:0", "sess-el:user-message:m1:0"]),
      `got=${JSON.stringify(gotKeys)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build carrydedupe wiring: carried turn chunk duplicating a freshly derived events chunk is dropped (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-carrydedupe-"));
  const stateDir = join(tmpRoot, "state");
  const sessionDir = join(stateDir, "sess-cd");
  const SUMMARY = "Carrydedupe summary describing the session work in sufficient detail here";
  const SAME = "Carrydedupe shared event user message text long enough to index";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "events.jsonl"),
      JSON.stringify({
        type: "user.message",
        id: "e1",
        data: { content: SAME, messageId: "m1" },
      }) + "\n",
      "utf8"
    );
    const setupStoreDb = new DatabaseSync(sessionStorePath);
    try {
      setupStoreDb.exec(
        "CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)"
      );
      setupStoreDb.exec("CREATE VIEW turns AS SELECT 1 AS session_id");
      setupStoreDb
        .prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)")
        .run("sess-cd", SUMMARY, "2024-12-19T00:00:00.000Z");
    } finally {
      setupStoreDb.close();
    }
    const setupDataDb = new DatabaseSync(dataDbPath);
    try {
      setupDataDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
      setupDataDb
        .prepare("INSERT INTO sessions (id, title, created_at) VALUES (?, ?, ?)")
        .run("sess-cd", "Event title", "2024-12-19T00:00:00.000Z");
    } finally {
      setupDataDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-cd:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-cd",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-19T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-cd:user-message:turn-0:0",
        hash: createHash("sha1").update(SAME, "utf8").digest("hex"),
        sessionId: "sess-cd",
        title: SUMMARY,
        sourceType: "user-message",
        date: "2024-12-19T00:00:00.000Z",
        text: SAME,
      },
      {
        key: "sess-cd:user-message:m1:0",
        hash: createHash("sha1").update(SAME, "utf8").digest("hex"),
        sessionId: "sess-cd",
        title: "Event title",
        sourceType: "user-message",
        date: "2024-12-19T00:00:00.000Z",
        text: SAME,
        origin: "data",
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build carrydedupe: build republishes with embed 0",
      out.includes("reuse: 2, embed: 0") && out.includes("wrote index"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    check(
      "build carrydedupe: meta drops duplicate turn chunk",
      JSON.stringify([...gotKeys].sort()) === JSON.stringify(["sess-cd:summary:summary:0", "sess-cd:user-message:m1:0"]),
      `got=${JSON.stringify(gotKeys)}`
    );
    check(
      "build carrydedupe: no stored chunks kept",
      !out.includes("kept stored chunks for"),
      out
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build nosessions wiring: missing sessions table converges (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-nosessions-"));
  const stateDir = join(tmpRoot, "state");
  const SUMMARY = "Nosessions summary describing the session work in sufficient detail here";
  const TURN_USER = "Nosessions turn user message long enough to index here now";
  const TURN_ASST = "Nosessions turn assistant reply long enough to index here";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    const setupStoreDb = new DatabaseSync(sessionStorePath);
    try {
      setupStoreDb.exec(
        "CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)"
      );
      setupStoreDb
        .prepare("INSERT INTO turns (session_id, turn_index, user_message, assistant_response, timestamp) VALUES (?, ?, ?, ?, ?)")
        .run("sess-ns", 0, TURN_USER, TURN_ASST, "2024-12-17T00:00:00.000Z");
    } finally {
      setupStoreDb.close();
    }
    const setupDataDb = new DatabaseSync(dataDbPath);
    try {
      setupDataDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      setupDataDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-ns:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-ns",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-17T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-ns:user-message:turn-0:0",
        hash: createHash("sha1").update(TURN_USER, "utf8").digest("hex"),
        sessionId: "sess-ns",
        title: SUMMARY,
        sourceType: "user-message",
        date: "2024-12-17T00:00:00.000Z",
        text: TURN_USER,
      },
      {
        key: "sess-ns:assistant-message:turn-0:0",
        hash: createHash("sha1").update(TURN_ASST, "utf8").digest("hex"),
        sessionId: "sess-ns",
        title: SUMMARY,
        sourceType: "assistant-message",
        date: "2024-12-17T00:00:00.000Z",
        text: TURN_ASST,
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build nosessions: missing sessions table converges",
      out.includes("wrote index"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    check(
      "build nosessions: meta drops summary chunk",
      JSON.stringify([...gotKeys].sort()) === JSON.stringify(["sess-ns:assistant-message:turn-0:0", "sess-ns:user-message:turn-0:0"]),
      `got=${JSON.stringify(gotKeys)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build nocheckpoints wiring: missing checkpoints table converges (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-nocheckpoints-"));
  const stateDir = join(tmpRoot, "state");
  const SUMMARY = "Nocheckpoints summary describing the session work in sufficient detail here";
  const TECH = "Nocheckpoints checkpoint technical detail long enough to index here";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    const setupStoreDb = new DatabaseSync(sessionStorePath);
    try {
      setupStoreDb.exec(
        "CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)"
      );
      setupStoreDb.exec(
        "CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)"
      );
      setupStoreDb
        .prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)")
        .run("sess-nc", SUMMARY, "2024-12-18T00:00:00.000Z");
    } finally {
      setupStoreDb.close();
    }
    const setupDataDb = new DatabaseSync(dataDbPath);
    try {
      setupDataDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      setupDataDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-nc:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-nc",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-18T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-nc:checkpoint-technical:checkpoint-1:0",
        hash: createHash("sha1").update(TECH, "utf8").digest("hex"),
        sessionId: "sess-nc",
        title: SUMMARY,
        sourceType: "checkpoint-technical",
        date: "2024-12-18T00:00:00.000Z",
        text: TECH,
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build nocheckpoints: missing checkpoints table converges",
      out.includes("wrote index"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    check(
      "build nocheckpoints: meta drops checkpoint chunk",
      JSON.stringify([...gotKeys].sort()) === JSON.stringify(["sess-nc:summary:summary:0"]),
      `got=${JSON.stringify(gotKeys)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build partialstore wiring: unreadable turns carry stored turn chunk forward (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-partialstore-"));
  const stateDir = join(tmpRoot, "state");
  const SUMMARY = "Partialstore summary describing the session work in sufficient detail here";
  const TURN_USER = "Partialstore turn user message long enough to index here";
  const TECH = "Partialstore checkpoint technical detail long enough to index here";
  const EVT1 = "Partialstore legacy event user message long enough to index 111";
  const EVT2 = "Partialstore data event user message long enough to index 2222";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    const setupStoreDb = new DatabaseSync(sessionStorePath);
    try {
      setupStoreDb.exec(
        "CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)"
      );
      setupStoreDb.exec("CREATE VIEW turns AS SELECT 1 AS session_id");
      setupStoreDb
        .prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)")
        .run("sess-ps", SUMMARY, "2024-12-09T00:00:00.000Z");
    } finally {
      setupStoreDb.close();
    }
    const setupDataDb = new DatabaseSync(dataDbPath);
    try {
      setupDataDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      setupDataDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-ps:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-ps",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-09T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-ps:user-message:turn-0:0",
        hash: createHash("sha1").update(TURN_USER, "utf8").digest("hex"),
        sessionId: "sess-ps",
        title: SUMMARY,
        sourceType: "user-message",
        date: "2024-12-09T00:00:00.000Z",
        text: TURN_USER,
      },
      {
        key: "sess-ps:checkpoint-technical:checkpoint-1:0",
        hash: createHash("sha1").update(TECH, "utf8").digest("hex"),
        sessionId: "sess-ps",
        title: SUMMARY,
        sourceType: "checkpoint-technical",
        date: "2024-12-09T00:00:00.000Z",
        text: TECH,
      },
      {
        key: "sess-ps:user-message:m1:0",
        hash: createHash("sha1").update(EVT1, "utf8").digest("hex"),
        sessionId: "sess-ps",
        title: "Legacy event title",
        sourceType: "user-message",
        date: "2024-12-09T00:00:00.000Z",
        text: EVT1,
      },
      {
        key: "sess-ps:user-message:turn-99:0",
        hash: createHash("sha1").update(EVT2, "utf8").digest("hex"),
        sessionId: "sess-ps",
        title: "Data event title",
        sourceType: "user-message",
        date: "2024-12-09T00:00:00.000Z",
        text: EVT2,
        origin: "data",
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build partialstore: build republishes with embed 0",
      out.includes("reuse: 2, embed: 0") && out.includes("wrote index"),
      out
    );
    check(
      "build partialstore: kept stored chunks logged",
      out.includes("kept stored chunks for 1 chunk(s): session store unavailable"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    check(
      "build partialstore: meta keeps turn chunk and drops checkpoint and events chunks",
      JSON.stringify([...gotKeys].sort()) === JSON.stringify(["sess-ps:summary:summary:0", "sess-ps:user-message:turn-0:0"]),
      `got=${JSON.stringify(gotKeys)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build noturns wiring: missing turns table converges, stored turn chunk drops (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-noturns-"));
  const stateDir = join(tmpRoot, "state");
  const SUMMARY = "Noturns summary describing the session work in sufficient detail here";
  const TURN_USER = "Noturns turn user message long enough to index here now";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    const setupStoreDb = new DatabaseSync(sessionStorePath);
    try {
      setupStoreDb.exec(
        "CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)"
      );
      setupStoreDb
        .prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)")
        .run("sess-nt", SUMMARY, "2024-12-11T00:00:00.000Z");
    } finally {
      setupStoreDb.close();
    }
    const setupDataDb = new DatabaseSync(dataDbPath);
    try {
      setupDataDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      setupDataDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-nt:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-nt",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-11T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-nt:user-message:turn-0:0",
        hash: createHash("sha1").update(TURN_USER, "utf8").digest("hex"),
        sessionId: "sess-nt",
        title: SUMMARY,
        sourceType: "user-message",
        date: "2024-12-11T00:00:00.000Z",
        text: TURN_USER,
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build noturns: missing turns table converges",
      out.includes("reuse: 1, embed: 0") && out.includes("wrote index"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    check(
      "build noturns: meta drops turn chunk",
      JSON.stringify([...gotKeys].sort()) === JSON.stringify(["sess-nt:summary:summary:0"]),
      `got=${JSON.stringify(gotKeys)}`
    );
    check(
      "build noturns: no carry-forward log",
      !out.includes("kept stored chunks for"),
      out
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build cpoutage wiring: unreadable checkpoints carry stored checkpoint chunk forward (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-cpoutage-"));
  const stateDir = join(tmpRoot, "state");
  const SUMMARY = "Cpoutage summary describing the session work in sufficient detail here";
  const TECH = "Cpoutage checkpoint technical detail long enough to index here";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    const setupStoreDb = new DatabaseSync(sessionStorePath);
    try {
      setupStoreDb.exec(
        "CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)"
      );
      setupStoreDb.exec(
        "CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)"
      );
      setupStoreDb.exec(
        "CREATE TABLE checkpoints (session_id TEXT, checkpoint_number INTEGER)"
      );
      setupStoreDb
        .prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)")
        .run("sess-cp", SUMMARY, "2024-12-12T00:00:00.000Z");
    } finally {
      setupStoreDb.close();
    }
    const setupDataDb = new DatabaseSync(dataDbPath);
    try {
      setupDataDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      setupDataDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-cp:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-cp",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-12T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-cp:checkpoint-technical:checkpoint-1:0",
        hash: createHash("sha1").update(TECH, "utf8").digest("hex"),
        sessionId: "sess-cp",
        title: SUMMARY,
        sourceType: "checkpoint-technical",
        date: "2024-12-12T00:00:00.000Z",
        text: TECH,
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build cpoutage: build reports nothing changed",
      out.includes("nothing changed"),
      out
    );
    check(
      "build cpoutage: checkpoints failure reported",
      out.includes("checkpoints unreadable"),
      out
    );
    check(
      "build cpoutage: kept stored chunks logged",
      out.includes("kept stored chunks for 1 chunk(s)"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    check(
      "build cpoutage: meta still contains checkpoint chunk",
      gotKeys.includes("sess-cp:checkpoint-technical:checkpoint-1:0"),
      `got=${JSON.stringify(gotKeys)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build clearedsummary wiring: cleared summary publishes placeholder even when turns unreadable (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-clearedsummary-"));
  const stateDir = join(tmpRoot, "state");
  const TECH = "Clearedsummary checkpoint technical detail long enough to index here";
  const sessionStorePath = join(tmpRoot, "session-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    const setupStoreDb = new DatabaseSync(sessionStorePath);
    try {
      setupStoreDb.exec(
        "CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)"
      );
      setupStoreDb.exec("CREATE VIEW turns AS SELECT 1 AS session_id");
      setupStoreDb.exec("CREATE TABLE checkpoints (session_id TEXT, checkpoint_number INTEGER, title TEXT, overview TEXT, history TEXT, work_done TEXT, technical_details TEXT, important_files TEXT, next_steps TEXT, created_at TEXT)");
      setupStoreDb
        .prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)")
        .run("sess-cs", "", "2024-12-10T00:00:00.000Z");
      setupStoreDb
        .prepare("INSERT INTO checkpoints (session_id, checkpoint_number, title, overview, history, work_done, technical_details, important_files, next_steps, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run("sess-cs", 1, null, null, null, null, TECH, null, null, "2024-12-10T00:00:00.000Z");
    } finally {
      setupStoreDb.close();
    }
    const setupDataDb = new DatabaseSync(dataDbPath);
    try {
      setupDataDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      setupDataDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-cs:checkpoint-technical:checkpoint-1:0",
        hash: createHash("sha1").update(TECH, "utf8").digest("hex"),
        sessionId: "sess-cs",
        title: "Old summary title",
        sourceType: "checkpoint-technical",
        date: "2024-12-10T00:00:00.000Z",
        text: TECH,
      },
    ];
    saveIndex([[1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out = runBuild();
    check(
      "build clearedsummary: build republishes with embed 0",
      out.includes("reuse: 1, embed: 0") && out.includes("wrote index"),
      out
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const got = meta.chunks.find((c) => c.key === "sess-cs:checkpoint-technical:checkpoint-1:0");
    check(
      "build clearedsummary: meta checkpoint title is placeholder",
      got !== undefined && got.title === "Untitled session",
      `got=${JSON.stringify(got && got.title)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
// ---------------------------------------------------------------- build storeonly wiring: stored chunks are the only source during store outage (spawned builder, temp sources/index)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-storeonly-"));
  const stateDir = join(tmpRoot, "state");
  const SUMMARY = "Storeonly summary describing the session work in sufficient detail here";
  const TURN_USER = "Storeonly turn user message long enough to index here";
  const sessionStorePath = join(tmpRoot, "no-store.db");
  const dataDbPath = join(tmpRoot, "data.db");
  const indexBin = join(tmpRoot, "index.bin");
  const indexMeta = join(tmpRoot, "index.meta.json");
  const indexLock = join(tmpRoot, "index.lock");
  const missingModel = join(tmpRoot, "no-model.gguf");
  const spawnEnv = {
    ...process.env,
    SESSION_SEARCH_SESSION_STORE_DB: sessionStorePath,
    SESSION_SEARCH_DATA_DB: dataDbPath,
    SESSION_SEARCH_STATE_DIR: stateDir,
    SESSION_SEARCH_INDEX_BIN: indexBin,
    SESSION_SEARCH_INDEX_META: indexMeta,
    SESSION_SEARCH_INDEX_LOCK: indexLock,
    SESSION_SEARCH_MODEL_PATH: missingModel,
  };
  const snap = snapshotEnv([
    "SESSION_SEARCH_SESSION_STORE_DB",
    "SESSION_SEARCH_DATA_DB",
    "SESSION_SEARCH_STATE_DIR",
    "SESSION_SEARCH_INDEX_BIN",
    "SESSION_SEARCH_INDEX_META",
    "SESSION_SEARCH_INDEX_LOCK",
    "SESSION_SEARCH_MODEL_PATH",
  ]);
  function runBuild() {
    try {
      return execFileSync(process.execPath, ["scripts/build-index.mjs"], {
        cwd: extRoot,
        env: spawnEnv,
        encoding: "utf8",
        timeout: 120000,
      });
    } catch (err) {
      return String(err.stdout || "") + String(err.stderr || "");
    }
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(sessionStorePath, { recursive: true });
    const setupDataDb = new DatabaseSync(dataDbPath);
    try {
      setupDataDb.exec(
        "CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)"
      );
    } finally {
      setupDataDb.close();
    }
    process.env.SESSION_SEARCH_SESSION_STORE_DB = spawnEnv.SESSION_SEARCH_SESSION_STORE_DB;
    process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
    process.env.SESSION_SEARCH_STATE_DIR = stateDir;
    process.env.SESSION_SEARCH_INDEX_BIN = indexBin;
    process.env.SESSION_SEARCH_INDEX_META = indexMeta;
    process.env.SESSION_SEARCH_INDEX_LOCK = indexLock;
    process.env.SESSION_SEARCH_MODEL_PATH = missingModel;
    const chunks = [
      {
        key: "sess-so:summary:summary:0",
        hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
        sessionId: "sess-so",
        title: SUMMARY,
        sourceType: "summary",
        date: "2024-12-07T00:00:00.000Z",
        text: SUMMARY,
      },
      {
        key: "sess-so:user-message:turn-0:0",
        hash: createHash("sha1").update(TURN_USER, "utf8").digest("hex"),
        sessionId: "sess-so",
        title: "Stored summary title",
        sourceType: "user-message",
        date: "2024-12-07T00:00:00.000Z",
        text: TURN_USER,
      },
    ];
    saveIndex([[1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });

    const out1 = runBuild();
    check(
      "build storeonly: outage build does not refuse empty index",
      !out1.includes("refusing to publish") && !out1.includes("build failed:"),
      out1
    );
    check(
      "build storeonly: kept stored chunks logged",
      out1.includes("kept stored chunks for 2 chunk(s): session store unavailable"),
      out1
    );
    const meta = JSON.parse(readFileSync(indexMeta, "utf8"));
    const gotKeys = meta.chunks.map((c) => c.key);
    check(
      "build storeonly: meta still contains both seeded chunks",
      JSON.stringify([...gotKeys].sort()) === JSON.stringify(["sess-so:summary:summary:0", "sess-so:user-message:turn-0:0"]),
      `got=${JSON.stringify(gotKeys)}`
    );

    rmSync(sessionStorePath, { recursive: true, force: true });
    const setupStoreDb = new DatabaseSync(sessionStorePath);
    try {
      setupStoreDb.exec(
        "CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)"
      );
      setupStoreDb.exec(
        "CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)"
      );
      setupStoreDb
        .prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)")
        .run("sess-so", SUMMARY, "2024-12-07T00:00:00.000Z");
      setupStoreDb
        .prepare("INSERT INTO turns (session_id, turn_index, user_message, assistant_response, timestamp) VALUES (?, ?, ?, ?, ?)")
        .run("sess-so", 0, TURN_USER, "", "2024-12-07T00:00:00.000Z");
    } finally {
      setupStoreDb.close();
    }

    const out2 = runBuild();
    check(
      "build storeonly: recovered store builds without failure",
      !out2.includes("build failed:"),
      out2
    );

    const deleteStoreDb = new DatabaseSync(sessionStorePath);
    try {
      deleteStoreDb.exec("DELETE FROM turns");
      deleteStoreDb.exec("DELETE FROM sessions");
    } finally {
      deleteStoreDb.close();
    }

    const out3 = runBuild();
    check(
      "build storeonly: chunks drop after store recovers and rows deleted",
      out3.includes("refusing to publish"),
      out3
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  check("partialWarningSuffix [] → empty", partialWarningSuffix([]) === "");
}
{
  const failures = [{ source: "/tmp/dir/events.jsonl", reason: "1 malformed line skipped" }];
  check(
    "partialWarningSuffix 1 → singular inline",
    partialWarningSuffix(failures) === " (WARNING: partial index, 1 source problem: events.jsonl: 1 malformed line skipped)",
    `got=${JSON.stringify(partialWarningSuffix(failures))}`
  );
}
{
  const failures = [
    { source: "/a/one.db", reason: "unopenable: boom" },
    { source: "/b/two.db", reason: "unreadable: nope" },
  ];
  check(
    "partialWarningSuffix 2 → plural inline",
    partialWarningSuffix(failures) === " (WARNING: partial index, 2 source problems: one.db: unopenable: boom; two.db: unreadable: nope)",
    `got=${JSON.stringify(partialWarningSuffix(failures))}`
  );
}
{
  const longReason = "0123456789".repeat(15);
  const failures = [
    { source: "/tmp/aaa.db", reason: longReason },
    { source: "/tmp/bbb.db", reason: "short reason one" },
    { source: "/tmp/ccc.db", reason: "short reason two" },
    { source: "/tmp/ddd.db", reason: "short reason three (hidden)" },
  ];
  const shown0 = "aaa.db: 01234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901";
  check(
    "partialWarningSuffix 4 → first-3 + 100-char + more",
    partialWarningSuffix(failures) === ` (WARNING: partial index, 4 source problems: ${shown0}; bbb.db: short reason one; ccc.db: short reason two; +1 more)`,
    `got=${JSON.stringify(partialWarningSuffix(failures))}`
  );
}
{
  check(
    "formatDoneLine [] → plain line",
    formatDoneLine(10, 4, []) === "wrote index: 10 chunks, 4 dims",
    `got=${JSON.stringify(formatDoneLine(10, 4, []))}`
  );
}
{
  const failures = [{ source: "/tmp/x.db", reason: "boom" }];
  check(
    "formatDoneLine 1 failure → line + singular suffix",
    formatDoneLine(10, 4, failures) === "wrote index: 10 chunks, 4 dims (WARNING: partial index, 1 source problem: x.db: boom)",
    `got=${JSON.stringify(formatDoneLine(10, 4, failures))}`
  );
}

// ---------------------------------------------------------------- read fixtures (isolated via temp dirs + SESSION_* env)
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-ev-"));
  const stateDir = join(tmpRoot, "state");
  const sessDir = join(stateDir, "sess-ev1");
  mkdirSync(sessDir, { recursive: true });
  const eventsPath = join(sessDir, "events.jsonl");
  const userText = "This is a sufficiently long user message for fixture testing 12345";
  const asstText = "This is a sufficiently long assistant reply for fixture testing 67890";
  const lines = [
    JSON.stringify({ type: "user.message", id: "m1", data: { messageId: "m1", content: userText } }),
    JSON.stringify({ type: "assistant.message", id: "m2", data: { messageId: "m2", content: asstText } }),
    "{not json",
    JSON.stringify({ type: "user.message", id: "m3", data: { messageId: "m3", content: "short" } }),
    JSON.stringify({ type: "other.event", id: "m4", data: {} }),
  ];
  writeFileSync(eventsPath, lines.join("\n") + "\n");
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = join(tmpRoot, "no-store.db");
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateDir;
  try {
    const res = readAllDocsWithFailures();
    check("read fixture events: collects 2 docs", res.docs.length === 2, `got=${res.docs.length}`);
    check("read fixture events: user doc present", res.docs.some((d) => d.text === userText));
    check("read fixture events: assistant doc present", res.docs.some((d) => d.text === asstText));
    check("read fixture events: docs carry data origin", res.docs.length > 0 && res.docs.every((d) => d.origin === "data"), `got=${JSON.stringify(res.docs.map((d) => d.origin))}`);
    check("read fixture events: 1 malformed failure", res.failures.length === 1, `got=${JSON.stringify(res.failures)}`);
    check(
      "read fixture events: badLines entry has source+reason",
      res.failures.length === 1 &&
        res.failures[0].source === eventsPath &&
        res.failures[0].reason === "1 malformed line skipped",
      `got=${JSON.stringify(res.failures)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-tail-"));
  const stateDir = join(tmpRoot, "state");
  const sessDir = join(stateDir, "sess-tail1");
  mkdirSync(sessDir, { recursive: true });
  const eventsPath = join(sessDir, "events.jsonl");
  const userText = "This is a sufficiently long user message for tail testing 12345";
  const asstText = "This is a sufficiently long assistant reply for tail testing 67890";
  const lines = [
    JSON.stringify({ type: "user.message", id: "t1", data: { messageId: "t1", content: userText } }),
    JSON.stringify({ type: "assistant.message", id: "t2", data: { messageId: "t2", content: asstText } }),
    "{truncated tail no newline",
  ];
  writeFileSync(eventsPath, lines.join("\n"));
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = join(tmpRoot, "no-store.db");
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateDir;
  try {
    const res = readAllDocsWithFailures();
    check("read fixture truncated tail: collects 2 docs", res.docs.length === 2, `got=${res.docs.length}`);
    check("read fixture truncated tail: no failure", res.failures.length === 0, `got=${JSON.stringify(res.failures)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-midtail-"));
  const stateDir = join(tmpRoot, "state");
  const sessDir = join(stateDir, "sess-midtail");
  mkdirSync(sessDir, { recursive: true });
  const eventsPath = join(sessDir, "events.jsonl");
  const userText = "This is a sufficiently long user message for midtail testing 12345";
  const asstText = "This is a sufficiently long assistant reply for midtail testing 67890";
  const lines = [
    JSON.stringify({ type: "user.message", id: "m1", data: { messageId: "m1", content: userText } }),
    "{mid bad line",
    JSON.stringify({ type: "assistant.message", id: "m2", data: { messageId: "m2", content: asstText } }),
    "{truncated tail",
  ];
  writeFileSync(eventsPath, lines.join("\n"));
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = join(tmpRoot, "no-store.db");
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateDir;
  try {
    const res = readAllDocsWithFailures();
    check("read fixture mid+tail: collects 2 docs", res.docs.length === 2, `got=${res.docs.length}`);
    check("read fixture mid+tail: 1 failure (mid counted)", res.failures.length === 1, `got=${JSON.stringify(res.failures)}`);
    check(
      "read fixture mid+tail: reason counts mid only",
      res.failures.length === 1 &&
        res.failures[0].source === eventsPath &&
        res.failures[0].reason === "1 malformed line skipped",
      `got=${JSON.stringify(res.failures)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-db-"));
  const dbPath = join(tmpRoot, "store.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const summaryText = "This is a long summary text that exceeds forty characters for testing";
  const turnUser = "This is a long user turn message exceeding forty characters 111";
  const turnAsst = "This is a long assistant turn reply exceeding forty characters 222";
  const setup = new DatabaseSync(dbPath);
  try {
    setup.exec("CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)");
    setup.exec("CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)");
    setup.prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)").run("sess-db1", summaryText, "2024-01-02T03:04:05.000Z");
    setup.prepare("INSERT INTO turns (session_id, turn_index, user_message, assistant_response, timestamp) VALUES (?, ?, ?, ?, ?)").run("sess-db1", 0, turnUser, turnAsst, "2024-01-02T04:00:00.000Z");
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = dbPath;
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    const res = readAllDocsWithFailures();
    check("read fixture db: collects 3 docs (summary+2 turns)", res.docs.length === 3, `got=${res.docs.length}`);
    check(
      "read fixture db: summary doc present",
      res.docs.some((d) => d.sourceType === "summary" && d.text === summaryText)
    );
    check(
      "read fixture db: turn user doc present",
      res.docs.some((d) => d.text === turnUser && d.sourceType === "user-message" && d.sourceId === "turn-0")
    );
    check(
      "read fixture db: turn assistant doc present",
      res.docs.some((d) => d.text === turnAsst && d.sourceType === "assistant-message" && d.sourceId === "turn-0")
    );
    check("read fixture db: no failures", res.failures.length === 0, `got=${JSON.stringify(res.failures)}`);
    check("read fixture db: docs carry no origin", res.docs.length > 0 && res.docs.every((d) => d.origin === undefined), `got=${JSON.stringify(res.docs.map((d) => d.origin))}`);
    check("read fixture db: sessionsReadable true", res.sessionsReadable === true, `got=${JSON.stringify(res.sessionsReadable)}`);
    check("read fixture db: checkpointsReadable true", res.checkpointsReadable === true, `got=${JSON.stringify(res.checkpointsReadable)}`);
    check("read fixture db: sessionsReadFailed false", res.sessionsReadFailed === false, `got=${JSON.stringify(res.sessionsReadFailed)}`);
    check("read fixture db: turnsReadFailed false", res.turnsReadFailed === false, `got=${JSON.stringify(res.turnsReadFailed)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-checkpoints-"));
  const dbPath = join(tmpRoot, "store.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const summaryText = "This is a checkpoint session summary text exceeding forty characters";
  const cp3Title = "Checkpoint three title unique text for checkpoint fixture 3A";
  const cp3Overview = "Checkpoint three overview unique text for checkpoint fixture 3B";
  const cp3History = "Checkpoint three history unique text for checkpoint fixture 3C";
  const cp3WorkDone = "Checkpoint three work done unique text for checkpoint fixture 3D";
  const cp3Technical = "Checkpoint three technical unique text for checkpoint fixture 3E";
  const cp3NextSteps = "Checkpoint three next steps unique text for checkpoint fixture 3F";
  const cp3ImportantFiles = "Checkpoint three important files unique text for fixture 3G excluded";
  const cp4Technical = "Checkpoint four technical unique text for checkpoint fixture 4E";
  const setup = new DatabaseSync(dbPath);
  try {
    setup.exec("CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)");
    setup.exec("CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)");
    setup.exec("CREATE TABLE checkpoints (session_id TEXT, checkpoint_number INTEGER, title TEXT, overview TEXT, history TEXT, work_done TEXT, technical_details TEXT, important_files TEXT, next_steps TEXT, created_at TEXT)");
    setup.prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)").run("sess-cp1", summaryText, "2024-05-06T07:08:09.000Z");
    setup.prepare("INSERT INTO checkpoints (session_id, checkpoint_number, title, overview, history, work_done, technical_details, important_files, next_steps, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("sess-cp1", 3, cp3Title, cp3Overview, cp3History, cp3WorkDone, cp3Technical, cp3ImportantFiles, cp3NextSteps, "2024-05-06T08:00:00.000Z");
    setup.prepare("INSERT INTO checkpoints (session_id, checkpoint_number, title, overview, history, work_done, technical_details, important_files, next_steps, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("sess-cp1", 4, null, "short", null, null, cp4Technical, null, null, "2024-05-06T09:00:00.000Z");
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = dbPath;
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    const res = readAllDocsWithFailures();
    const checkpointDocs = res.docs.filter((d) => d.sourceType.startsWith("checkpoint-"));
    check("read fixture checkpoints: exactly 7 checkpoint docs", checkpointDocs.length === 7, `got=${checkpointDocs.length} docs=${JSON.stringify(res.docs.map((d) => d.sourceType))}`);
    check("read fixture checkpoints: collects 8 docs (summary+7 checkpoints)", res.docs.length === 8, `got=${res.docs.length}`);
    check(
      "read fixture checkpoints: cp3 title doc present",
      res.docs.some((d) => d.text === cp3Title && d.sourceType === "checkpoint-title" && d.sourceId === "checkpoint-3" && d.sessionId === "sess-cp1")
    );
    check(
      "read fixture checkpoints: cp3 overview doc present",
      res.docs.some((d) => d.text === cp3Overview && d.sourceType === "checkpoint-overview" && d.sourceId === "checkpoint-3" && d.sessionId === "sess-cp1")
    );
    check(
      "read fixture checkpoints: cp3 history doc present",
      res.docs.some((d) => d.text === cp3History && d.sourceType === "checkpoint-history" && d.sourceId === "checkpoint-3" && d.sessionId === "sess-cp1")
    );
    check(
      "read fixture checkpoints: cp3 work-done doc present",
      res.docs.some((d) => d.text === cp3WorkDone && d.sourceType === "checkpoint-work-done" && d.sourceId === "checkpoint-3" && d.sessionId === "sess-cp1")
    );
    check(
      "read fixture checkpoints: cp3 technical doc present",
      res.docs.some((d) => d.text === cp3Technical && d.sourceType === "checkpoint-technical" && d.sourceId === "checkpoint-3" && d.sessionId === "sess-cp1")
    );
    check(
      "read fixture checkpoints: cp3 next-steps doc present",
      res.docs.some((d) => d.text === cp3NextSteps && d.sourceType === "checkpoint-next-steps" && d.sourceId === "checkpoint-3" && d.sessionId === "sess-cp1")
    );
    check(
      "read fixture checkpoints: cp4 technical doc present",
      res.docs.some((d) => d.text === cp4Technical && d.sourceType === "checkpoint-technical" && d.sourceId === "checkpoint-4" && d.sessionId === "sess-cp1")
    );
    check(
      "read fixture checkpoints: no doc has short cp4 overview text",
      !res.docs.some((d) => d.text === "short")
    );
    check(
      "read fixture checkpoints: cp3 docs title is session summary",
      checkpointDocs.filter((d) => d.sourceId === "checkpoint-3").length === 6 &&
        checkpointDocs.filter((d) => d.sourceId === "checkpoint-3").every((d) => d.title === summaryText),
      `got=${JSON.stringify(checkpointDocs.map((d) => d.title))}`
    );
    check(
      "read fixture checkpoints: cp3 docs date is checkpoint created_at",
      checkpointDocs.filter((d) => d.sourceId === "checkpoint-3").length === 6 &&
        checkpointDocs.filter((d) => d.sourceId === "checkpoint-3").every((d) => d.date === "2024-05-06T08:00:00.000Z"),
      `got=${JSON.stringify(checkpointDocs.map((d) => d.date))}`
    );
    check(
      "read fixture checkpoints: cp4 technical title is session summary",
      res.docs.some((d) => d.text === cp4Technical && d.title === summaryText),
      `got=${JSON.stringify(res.docs.filter((d) => d.text === cp4Technical).map((d) => d.title))}`
    );
    check(
      "read fixture checkpoints: cp4 technical date is checkpoint created_at",
      res.docs.some((d) => d.text === cp4Technical && d.date === "2024-05-06T09:00:00.000Z"),
      `got=${JSON.stringify(res.docs.filter((d) => d.text === cp4Technical).map((d) => d.date))}`
    );
    check(
      "read fixture checkpoints: no doc text equals important_files",
      !res.docs.some((d) => d.text === cp3ImportantFiles)
    );
    check("read fixture checkpoints: no failures", res.failures.length === 0, `got=${JSON.stringify(res.failures)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-nocheckpoints-"));
  const dbPath = join(tmpRoot, "store.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const summaryText = "This is a no-checkpoints session summary text exceeding forty chars";
  const turnUser = "This is a no-checkpoints user turn message exceeding forty chars 555";
  const turnAsst = "This is a no-checkpoints assistant turn reply exceeding forty chars 666";
  const setup = new DatabaseSync(dbPath);
  try {
    setup.exec("CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)");
    setup.exec("CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)");
    setup.prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)").run("sess-nocp1", summaryText, "2024-06-07T08:09:10.000Z");
    setup.prepare("INSERT INTO turns (session_id, turn_index, user_message, assistant_response, timestamp) VALUES (?, ?, ?, ?, ?)").run("sess-nocp1", 0, turnUser, turnAsst, "2024-06-07T09:00:00.000Z");
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = dbPath;
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    const res = readAllDocsWithFailures();
    check("read fixture no-checkpoints-table: collects 3 docs (summary+2 turns)", res.docs.length === 3, `got=${res.docs.length} docs=${JSON.stringify(res.docs.map((d) => d.sourceType))}`);
    check(
      "read fixture no-checkpoints-table: summary doc present",
      res.docs.some((d) => d.sourceType === "summary" && d.text === summaryText)
    );
    check(
      "read fixture no-checkpoints-table: turn user doc present",
      res.docs.some((d) => d.text === turnUser && d.sourceType === "user-message" && d.sourceId === "turn-0")
    );
    check(
      "read fixture no-checkpoints-table: turn assistant doc present",
      res.docs.some((d) => d.text === turnAsst && d.sourceType === "assistant-message" && d.sourceId === "turn-0")
    );
    check("read fixture no-checkpoints-table: no failures (quiet skip)", res.failures.length === 0, `got=${JSON.stringify(res.failures)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-badcheckpoints-"));
  const dbPath = join(tmpRoot, "store.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const summaryText = "This is a bad-checkpoints session summary text exceeding forty chars";
  const setup = new DatabaseSync(dbPath);
  try {
    setup.exec("CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)");
    setup.exec("CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)");
    setup.exec("CREATE TABLE checkpoints (session_id TEXT, checkpoint_number INTEGER)");
    setup.prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)").run("sess-badcp1", summaryText, "2024-07-08T09:10:11.000Z");
    setup.prepare("INSERT INTO checkpoints (session_id, checkpoint_number) VALUES (?, ?)").run("sess-badcp1", 1);
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = dbPath;
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    let res = { docs: [], failures: [] };
    let threw = null;
    try {
      res = readAllDocsWithFailures();
    } catch (err) {
      threw = err;
    }
    check("read fixture bad-checkpoints-table: does not throw", threw === null, threw ? threw.message : "");
    check(
      "read fixture bad-checkpoints-table: summary doc still collected",
      res.docs.some((d) => d.sourceType === "summary" && d.text === summaryText),
      `got docs=${JSON.stringify(res.docs.map((d) => d.sourceType))}`
    );
    check("read fixture bad-checkpoints-table: exactly 1 failure", res.failures.length === 1, `got=${JSON.stringify(res.failures)}`);
    check(
      "read fixture bad-checkpoints-table: failure reason mentions checkpoints",
      res.failures.length === 1 && /checkpoint/i.test(res.failures[0].reason),
      `got=${JSON.stringify(res.failures)}`
    );
    check(
      "read fixture bad-checkpoints-table: failure source is dbPath",
      res.failures.length === 1 && res.failures[0].source === dbPath,
      `got=${JSON.stringify(res.failures)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-cp-fallbacks-"));
  const dbPath = join(tmpRoot, "store.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const summaryText = "Checkpoint fallbacks known-session summary text exceeding forty chars";
  const orphanOverview = "Orphan checkpoint overview unique text for fallback fixture 1A";
  const knownOverview = "Known checkpoint overview unique text for fallback fixture 2A";
  const overview39 = "123456789012345678901234567890123456789";
  const overview40 = "1234567890123456789012345678901234567890";
  const setup = new DatabaseSync(dbPath);
  try {
    setup.exec("CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)");
    setup.exec("CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)");
    setup.exec("CREATE TABLE checkpoints (session_id TEXT, checkpoint_number INTEGER, title TEXT, overview TEXT, history TEXT, work_done TEXT, technical_details TEXT, important_files TEXT, next_steps TEXT, created_at TEXT)");
    setup.prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)").run("sess-known", summaryText, "2024-07-01T00:00:00.000Z");
    setup.prepare("INSERT INTO checkpoints (session_id, checkpoint_number, title, overview, history, work_done, technical_details, important_files, next_steps, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("sess-orphan", 1, null, orphanOverview, null, null, null, null, null, "2024-07-02T00:00:00.000Z");
    setup.prepare("INSERT INTO checkpoints (session_id, checkpoint_number, title, overview, history, work_done, technical_details, important_files, next_steps, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("sess-known", 2, null, knownOverview, null, null, null, null, null, null);
    setup.prepare("INSERT INTO checkpoints (session_id, checkpoint_number, title, overview, history, work_done, technical_details, important_files, next_steps, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("sess-known", 3, null, overview39, null, null, null, null, null, null);
    setup.prepare("INSERT INTO checkpoints (session_id, checkpoint_number, title, overview, history, work_done, technical_details, important_files, next_steps, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("sess-known", 4, null, overview40, null, null, null, null, null, null);
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = dbPath;
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    const res = readAllDocsWithFailures();
    const checkpointDocs = res.docs.filter((d) => d.sourceType.startsWith("checkpoint-"));
    check("read fixture checkpoint fallbacks: exactly 3 checkpoint docs", checkpointDocs.length === 3, `got=${checkpointDocs.length} docs=${JSON.stringify(res.docs.map((d) => d.sourceType))}`);
    check(
      "read fixture checkpoint fallbacks: orphan ckpt1 overview has Untitled title and checkpoint date",
      res.docs.some((d) => d.text === orphanOverview && d.sourceType === "checkpoint-overview" && d.sourceId === "checkpoint-1" && d.title === "Untitled session" && d.date === "2024-07-02T00:00:00.000Z"),
      `got=${JSON.stringify(res.docs.filter((d) => d.sourceId === "checkpoint-1"))}`
    );
    check(
      "read fixture checkpoint fallbacks: known ckpt2 overview has session title and session date fallback",
      res.docs.some((d) => d.text === knownOverview && d.sourceType === "checkpoint-overview" && d.sourceId === "checkpoint-2" && d.title === summaryText && d.date === "2024-07-01T00:00:00.000Z"),
      `got=${JSON.stringify(res.docs.filter((d) => d.sourceId === "checkpoint-2"))}`
    );
    check(
      "read fixture checkpoint fallbacks: no doc has 39-char overview text",
      !res.docs.some((d) => d.text === overview39)
    );
    check(
      "read fixture checkpoint fallbacks: ckpt4 40-char overview doc present",
      res.docs.some((d) => d.text === overview40 && d.sourceType === "checkpoint-overview" && d.sourceId === "checkpoint-4")
    );
    check("read fixture checkpoint fallbacks: no failures", res.failures.length === 0, `got=${JSON.stringify(res.failures)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-cp-order-"));
  const dbPath = join(tmpRoot, "store.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const summaryText = "Checkpoint order fixture session summary text exceeding forty chars";
  const sharedOverview = "Shared checkpoint overview identical text for dedupe order 5A";
  const setup = new DatabaseSync(dbPath);
  try {
    setup.exec("CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)");
    setup.exec("CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)");
    setup.exec("CREATE TABLE checkpoints (session_id TEXT, checkpoint_number INTEGER, title TEXT, overview TEXT, history TEXT, work_done TEXT, technical_details TEXT, important_files TEXT, next_steps TEXT, created_at TEXT)");
    setup.prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)").run("sess-ord", summaryText, "2024-08-01T00:00:00.000Z");
    // Deliberately insert checkpoint 5 before checkpoint 3: only ORDER BY
    // checkpoint_number makes ckpt3 the dedupe winner for the identical
    // overview text; insertion/rowid order would keep ckpt5 instead.
    setup.prepare("INSERT INTO checkpoints (session_id, checkpoint_number, title, overview, history, work_done, technical_details, important_files, next_steps, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("sess-ord", 5, null, sharedOverview, null, null, null, null, null, "2024-08-01T01:00:00.000Z");
    setup.prepare("INSERT INTO checkpoints (session_id, checkpoint_number, title, overview, history, work_done, technical_details, important_files, next_steps, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("sess-ord", 3, null, sharedOverview, null, null, null, null, null, "2024-08-01T01:00:00.000Z");
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = dbPath;
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    const res = readAllDocsWithFailures();
    const overviewDocs = res.docs.filter((d) => d.sourceType === "checkpoint-overview");
    check("read fixture checkpoint order: exactly 1 checkpoint-overview doc survives dedupe", overviewDocs.length === 1, `got=${overviewDocs.length} docs=${JSON.stringify(overviewDocs.map((d) => d.sourceId))}`);
    check(
      "read fixture checkpoint order: surviving checkpoint-overview doc is checkpoint-3",
      overviewDocs.length === 1 && overviewDocs[0].sourceId === "checkpoint-3",
      `got=${JSON.stringify(overviewDocs.map((d) => d.sourceId))}`
    );
    check("read fixture checkpoint order: no failures", res.failures.length === 0, `got=${JSON.stringify(res.failures)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-cp-view-"));
  const dbPath = join(tmpRoot, "store.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const summaryText = "View checkpoints fixture summary text exceeding forty characters";
  const setup = new DatabaseSync(dbPath);
  try {
    setup.exec("CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)");
    setup.exec("CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)");
    // A view named checkpoints (lacking the text columns the reader selects)
    // is not the checkpoints table: it must be skipped quietly, not a failure.
    setup.exec("CREATE VIEW checkpoints AS SELECT id AS session_id, 1 AS checkpoint_number FROM sessions");
    setup.prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)").run("sess-viewcp", summaryText, "2024-09-01T00:00:00.000Z");
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = dbPath;
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    const res = readAllDocsWithFailures();
    check(
      "read fixture checkpoints-view: summary doc collected",
      res.docs.some((d) => d.sourceType === "summary" && d.text === summaryText),
      `got docs=${JSON.stringify(res.docs.map((d) => d.sourceType))}`
    );
    check("read fixture checkpoints-view: no failures (quiet skip for a view)", res.failures.length === 0, `got=${JSON.stringify(res.failures)}`);
    check(
      "read fixture checkpoints-view: no checkpoint- docs",
      !res.docs.some((d) => d.sourceType.startsWith("checkpoint-")),
      `got docs=${JSON.stringify(res.docs.map((d) => d.sourceType))}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-build-checkpoints-"));
  const dbPath = join(tmpRoot, "store.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const SUMMARY = "Build stability session summary covering checkpoint search wiring";
  const OVERVIEW = "Checkpoint overview describing the build stability fixture goal";
  const TECH = "Technical details pinning chunk keys hashes titles and dates exactly";
  const setup = new DatabaseSync(dbPath);
  try {
    setup.exec("CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)");
    setup.exec("CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)");
    setup.exec("CREATE TABLE checkpoints (session_id TEXT, checkpoint_number INTEGER, title TEXT, overview TEXT, history TEXT, work_done TEXT, technical_details TEXT, important_files TEXT, next_steps TEXT, created_at TEXT)");
    setup.prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)").run("sess-bt", SUMMARY, "2024-10-01T00:00:00.000Z");
    setup.prepare("INSERT INTO checkpoints (session_id, checkpoint_number, title, overview, history, work_done, technical_details, important_files, next_steps, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("sess-bt", 2, null, OVERVIEW, null, null, TECH, null, null, "2024-10-01T01:00:00.000Z");
  } finally {
    setup.close();
  }
  const overrides = {
    SESSION_SEARCH_SESSION_STORE_DB: dbPath,
    SESSION_SEARCH_DATA_DB: join(tmpRoot, "no-data.db"),
    SESSION_SEARCH_STATE_DIR: stateEmpty,
    SESSION_SEARCH_INDEX_BIN: join(tmpRoot, "index.bin"),
    SESSION_SEARCH_INDEX_META: join(tmpRoot, "index.meta.json"),
    SESSION_SEARCH_INDEX_LOCK: join(tmpRoot, "index.lock"),
    SESSION_SEARCH_MODEL_PATH: join(tmpRoot, "no-model.gguf"),
  };
  // Seed an index matching exactly what the builder derives from the store
  // above (one <1500-char chunk per doc), so both builds take the
  // nothing-changed fast path without embedding (the model file is missing).
  const chunks = [
    {
      key: "sess-bt:summary:summary:0",
      hash: createHash("sha1").update(SUMMARY, "utf8").digest("hex"),
      sessionId: "sess-bt",
      title: SUMMARY,
      sourceType: "summary",
      date: "2024-10-01T00:00:00.000Z",
      text: SUMMARY,
    },
    {
      key: "sess-bt:checkpoint-overview:checkpoint-2:0",
      hash: createHash("sha1").update(OVERVIEW, "utf8").digest("hex"),
      sessionId: "sess-bt",
      title: SUMMARY,
      sourceType: "checkpoint-overview",
      date: "2024-10-01T01:00:00.000Z",
      text: OVERVIEW,
    },
    {
      key: "sess-bt:checkpoint-technical:checkpoint-2:0",
      hash: createHash("sha1").update(TECH, "utf8").digest("hex"),
      sessionId: "sess-bt",
      title: SUMMARY,
      sourceType: "checkpoint-technical",
      date: "2024-10-01T01:00:00.000Z",
      text: TECH,
    },
  ];
  try {
    const snap = snapshotEnv(Object.keys(overrides));
    try {
      for (const k of Object.keys(overrides)) process.env[k] = overrides[k];
      saveIndex([[1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0]], chunks, 4, { name: "no-model.gguf" });
    } finally {
      restoreEnv(snap);
    }
    const spawnEnv = { ...process.env, ...overrides };
    function runBuild() {
      try {
        return execFileSync(process.execPath, [join(extRoot, "scripts", "build-index.mjs")], {
          cwd: extRoot,
          env: spawnEnv,
          encoding: "utf8",
          timeout: 120000,
        });
      } catch (err) {
        return `${String(err.stdout ?? "")}${String(err.stderr ?? "")}`;
      }
    }
    // Seeded chunks use exact keys/hashes/titles/dates the builder derives for this fixture, so two consecutive
    // builds reporting nothing changed proves checkpoint derivation stability across consecutive builds
    // (no periodic re-embed churn); the saveIndex write path is covered by the store tests above in this file.
    const out1 = runBuild();
    const out2 = runBuild();
    check("build checkpoints: first build reports nothing changed", out1.includes("nothing changed"), out1);
    check("build checkpoints: second build reports nothing changed", out2.includes("nothing changed"), out2);
    check(
      "build checkpoints: builds did not fail",
      !out1.includes("build failed:") && !out2.includes("build failed:"),
      `out1=${out1} out2=${out2}`
    );
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-noturns-"));
  const dbPath = join(tmpRoot, "store.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const summaryText = "This is a sessions-only summary exceeding forty characters for testing";
  const setup = new DatabaseSync(dbPath);
  try {
    setup.exec("CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)");
    setup.prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)").run("sess-noturns", summaryText, "2024-02-03T04:05:06.000Z");
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = dbPath;
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    const res = readAllDocsWithFailures();
    check("read fixture sessions-no-turns: collects 1 doc", res.docs.length === 1, `got=${res.docs.length}`);
    check(
      "read fixture sessions-no-turns: summary doc present",
      res.docs.some((d) => d.sourceType === "summary" && d.text === summaryText)
    );
    check("read fixture sessions-no-turns: 1 failure", res.failures.length === 1, `got=${JSON.stringify(res.failures)}`);
    check(
      "read fixture sessions-no-turns: exact turns-missing reason",
      res.failures.length === 1 &&
        res.failures[0].source === dbPath &&
        res.failures[0].reason === "missing table 'turns'",
      `got=${JSON.stringify(res.failures)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-nosess-"));
  const dbPath = join(tmpRoot, "store.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const turnUser = "This is a turns-only user message exceeding forty characters 333";
  const turnAsst = "This is a turns-only assistant reply exceeding forty characters 444";
  const setup = new DatabaseSync(dbPath);
  try {
    setup.exec("CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)");
    setup.prepare("INSERT INTO turns (session_id, turn_index, user_message, assistant_response, timestamp) VALUES (?, ?, ?, ?, ?)").run("sess-nosess", 0, turnUser, turnAsst, "2024-03-04T05:06:07.000Z");
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = dbPath;
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    const res = readAllDocsWithFailures();
    check("read fixture turns-no-sessions: collects 2 docs", res.docs.length === 2, `got=${res.docs.length}`);
    check(
      "read fixture turns-no-sessions: titles fall back to Untitled",
      res.docs.length === 2 && res.docs.every((d) => d.title === "Untitled session"),
      `got=${JSON.stringify(res.docs.map((d) => d.title))}`
    );
    check("read fixture turns-no-sessions: 1 failure", res.failures.length === 1, `got=${JSON.stringify(res.failures)}`);
    check(
      "read fixture turns-no-sessions: exact sessions-missing reason",
      res.failures.length === 1 &&
        res.failures[0].source === dbPath &&
        res.failures[0].reason === "missing table 'sessions'",
      `got=${JSON.stringify(res.failures)}`
    );
    check("read fixture turns-no-sessions: sessionsReadable false", res.sessionsReadable === false, `got=${JSON.stringify(res.sessionsReadable)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-empty-"));
  const stateEmpty = join(tmpRoot, "state");
  mkdirSync(stateEmpty, { recursive: true });
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = join(tmpRoot, "no-store.db");
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    const res = readAllDocsWithFailures();
    check("read fixture empty dir: docs []", res.docs.length === 0, `got=${res.docs.length}`);
    check("read fixture empty dir: failures []", res.failures.length === 0, `got=${JSON.stringify(res.failures)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-absent-"));
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = join(tmpRoot, "no-store.db");
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = join(tmpRoot, "no-such-state-dir");
  try {
    const res = readAllDocsWithFailures();
    check("read fixture absent state dir: docs []", res.docs.length === 0, `got=${res.docs.length}`);
    check("read fixture absent state dir: failures [] (silent)", res.failures.length === 0, `got=${JSON.stringify(res.failures)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-unopen-"));
  const dirAsDb = join(tmpRoot, "dir-as-db");
  mkdirSync(dirAsDb, { recursive: true });
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = dirAsDb;
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    const res = readAllDocsWithFailures();
    check("read fixture dir-as-db: docs []", res.docs.length === 0, `got=${res.docs.length}`);
    check(
      "read fixture dir-as-db: unopenable failure recorded",
      res.failures.some((f) => f.source === dirAsDb && f.reason.startsWith("unopenable:")),
      `got=${JSON.stringify(res.failures)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-filestate-"));
  const fileAsState = join(tmpRoot, "file-as-state");
  writeFileSync(fileAsState, "not a directory");
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = join(tmpRoot, "no-store.db");
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = fileAsState;
  try {
    const res = readAllDocsWithFailures();
    check("read fixture file-as-stateDir: docs []", res.docs.length === 0, `got=${res.docs.length}`);
    check(
      "read fixture file-as-stateDir: unreadable failure recorded",
      res.failures.some((f) => f.source === fileAsState && f.reason.startsWith("unreadable:")),
      `got=${JSON.stringify(res.failures)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-titlesrc-nostable-"));
  const dataDbPath = join(tmpRoot, "data.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const setup = new DatabaseSync(dataDbPath);
  try {
    setup.exec("CREATE TABLE other (x TEXT)");
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = join(tmpRoot, "no-store.db");
  process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    const res = readAllDocsWithFailures();
    check("read fixture titlesrc-nostable: titleSourceAvailable === false", res.titleSourceAvailable === false, `got=${JSON.stringify(res.titleSourceAvailable)}`);
    check("read fixture titlesrc-nostable: exactly 1 failure for missing sessions table", res.failures.length === 1 && res.failures[0].source === dataDbPath && res.failures[0].reason === "missing table 'sessions'", `got=${JSON.stringify(res.failures)}`);
    check("read fixture titlesrc-nostable: docs []", res.docs.length === 0, `got=${res.docs.length}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-titlesrc-view-"));
  const dataDbPath = join(tmpRoot, "data.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const setup = new DatabaseSync(dataDbPath);
  try {
    setup.exec("CREATE VIEW sessions AS SELECT 1 AS id");
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = join(tmpRoot, "no-store.db");
  process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    let res = null;
    let threw = null;
    try {
      res = readAllDocsWithFailures();
    } catch (err) {
      threw = err;
    }
    check("read fixture titlesrc-view: does not throw", threw === null, threw ? threw.message : "");
    check("read fixture titlesrc-view: titleSourceAvailable === false", res !== null && res.titleSourceAvailable === false, `got=${JSON.stringify(res && res.titleSourceAvailable)}`);
    check("read fixture titlesrc-view: titles unreadable failure recorded", res !== null && res.failures.some((f) => f.source === dataDbPath && f.reason.startsWith("titles unreadable:")), `got=${JSON.stringify(res && res.failures)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-titlesrc-healthy-"));
  const dataDbPath = join(tmpRoot, "data.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const setup = new DatabaseSync(dataDbPath);
  try {
    setup.exec("CREATE TABLE sessions (id TEXT, title TEXT, created_at TEXT)");
    setup.prepare("INSERT INTO sessions (id, title, created_at) VALUES (?, ?, ?)").run("sess-titlesrc-healthy", "Healthy title", "2024-06-07T08:09:10.000Z");
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = join(tmpRoot, "no-store.db");
  process.env.SESSION_SEARCH_DATA_DB = dataDbPath;
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    const res = readAllDocsWithFailures();
    check("read fixture titlesrc-healthy: titleSourceAvailable === true", res.titleSourceAvailable === true, `got=${JSON.stringify(res.titleSourceAvailable)}`);
    check("read fixture titlesrc-healthy: failures []", res.failures.length === 0, `got=${JSON.stringify(res.failures)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-storeview-"));
  const dbPath = join(tmpRoot, "store.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const turnUser = "This is a store-view user turn message exceeding forty chars";
  const turnAsst = "This is a store-view assistant reply exceeding forty chars";
  const setup = new DatabaseSync(dbPath);
  try {
    setup.exec("CREATE VIEW sessions AS SELECT 1 AS id");
    setup.exec("CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT)");
    setup.prepare("INSERT INTO turns (session_id, turn_index, user_message, assistant_response, timestamp) VALUES (?, ?, ?, ?, ?)").run("sess-storeview", 0, turnUser, turnAsst, "2024-12-03T00:00:00.000Z");
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = dbPath;
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    let res = null;
    let threw = null;
    try {
      res = readAllDocsWithFailures();
    } catch (err) {
      threw = err;
    }
    check("read fixture store-view: does not throw", threw === null, threw ? threw.message : "");
    check("read fixture store-view: sessionsReadable false", res !== null && res.sessionsReadable === false, `got=${JSON.stringify(res && res.sessionsReadable)}`);
    check("read fixture store-view: sessions unreadable failure recorded", res !== null && res.failures.some((f) => f.source === dbPath && f.reason.startsWith("sessions unreadable:")), `got=${JSON.stringify(res && res.failures)}`);
    check("read fixture store-view: sessionsReadFailed true", res !== null && res.sessionsReadFailed === true, `got=${JSON.stringify(res && res.sessionsReadFailed)}`);
    check(
      "read fixture store-view: turn docs collected with placeholder title",
      res !== null && res.docs.length === 2 && res.docs.every((d) => d.title === "Untitled session"),
      `got=${JSON.stringify(res && res.docs)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-turnsview-"));
  const dbPath = join(tmpRoot, "store.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  const SUMMARY = "Turns-view summary describing the session work in sufficient detail here";
  const setup = new DatabaseSync(dbPath);
  try {
    setup.exec("CREATE TABLE sessions (id TEXT, summary TEXT, created_at TEXT)");
    setup.exec("CREATE VIEW turns AS SELECT 1 AS session_id");
    setup.prepare("INSERT INTO sessions (id, summary, created_at) VALUES (?, ?, ?)").run("sess-turnsview", SUMMARY, "2024-12-04T00:00:00.000Z");
  } finally {
    setup.close();
  }
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = dbPath;
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    let res = null;
    let threw = null;
    try {
      res = readAllDocsWithFailures();
    } catch (err) {
      threw = err;
    }
    check("read fixture turns-view: does not throw", threw === null, threw ? threw.message : "");
    check("read fixture turns-view: storeReadable false", res !== null && res.storeReadable === false, `got=${JSON.stringify(res && res.storeReadable)}`);
    check("read fixture turns-view: sessionsReadable true", res !== null && res.sessionsReadable === true, `got=${JSON.stringify(res && res.sessionsReadable)}`);
    check("read fixture turns-view: turnsReadFailed true", res !== null && res.turnsReadFailed === true, `got=${JSON.stringify(res && res.turnsReadFailed)}`);
    check("read fixture turns-view: sessionsReadFailed false", res !== null && res.sessionsReadFailed === false, `got=${JSON.stringify(res && res.sessionsReadFailed)}`);
    check("read fixture turns-view: checkpointsReadable true", res !== null && res.checkpointsReadable === true, `got=${JSON.stringify(res && res.checkpointsReadable)}`);
    check("read fixture turns-view: turns unreadable failure recorded", res !== null && res.failures.some((f) => f.source === dbPath && f.reason.startsWith("turns unreadable:")), `got=${JSON.stringify(res && res.failures)}`);
    check(
      "read fixture turns-view: summary doc collected",
      res !== null && res.docs.some((d) => d.sourceType === "summary" && d.text === SUMMARY),
      `got=${JSON.stringify(res && res.docs)}`
    );
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-garbagestore-"));
  const dbPath = join(tmpRoot, "store.db");
  const stateEmpty = join(tmpRoot, "state-empty");
  mkdirSync(stateEmpty, { recursive: true });
  writeFileSync(dbPath, "this is not a sqlite database");
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = dbPath;
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateEmpty;
  try {
    let res = null;
    let threw = null;
    try {
      res = readAllDocsWithFailures();
    } catch (err) {
      threw = err;
    }
    check("read fixture garbage-store: does not throw", threw === null, threw ? threw.message : "");
    check("read fixture garbage-store: sessionsReadFailed true", res !== null && res.sessionsReadFailed === true, `got=${JSON.stringify(res && res.sessionsReadFailed)} failures=${JSON.stringify(res && res.failures)}`);
    check("read fixture garbage-store: no missing-table misclassification", res !== null && !res.failures.some((f) => f.reason === "missing table 'sessions'"), `got=${JSON.stringify(res && res.failures.map((f) => f.reason))}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-eventsdir-"));
  const stateDir = join(tmpRoot, "state");
  const eventsPath = join(stateDir, "sess-ed", "events.jsonl");
  mkdirSync(eventsPath, { recursive: true });
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = join(tmpRoot, "no-store.db");
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateDir;
  try {
    let res = null;
    let threw = null;
    try {
      res = readAllDocsWithFailures();
    } catch (err) {
      threw = err;
    }
    check("read fixture events-dir: does not throw", threw === null, threw ? threw.message : "");
    check("read fixture events-dir: unreadable failure with code recorded", res !== null && res.failures.some((f) => f.source === eventsPath && f.code === "unreadable" && typeof f.reason === "string" && f.reason.startsWith("unreadable:")), `got=${JSON.stringify(res && res.failures)}`);
    check("read fixture events-dir: docs empty", res !== null && res.docs.length === 0, `got=${JSON.stringify(res && res.docs)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

{
  const tmpRoot = mkdtempSync(join(tmpdir(), "ss-unit-read-noevents-"));
  const stateDir = join(tmpRoot, "state");
  mkdirSync(join(stateDir, "sess-ne"), { recursive: true });
  const snap = snapshotEnv(["SESSION_SEARCH_SESSION_STORE_DB", "SESSION_SEARCH_DATA_DB", "SESSION_SEARCH_STATE_DIR"]);
  process.env.SESSION_SEARCH_SESSION_STORE_DB = join(tmpRoot, "no-store.db");
  process.env.SESSION_SEARCH_DATA_DB = join(tmpRoot, "no-data.db");
  process.env.SESSION_SEARCH_STATE_DIR = stateDir;
  try {
    let res = null;
    let threw = null;
    try {
      res = readAllDocsWithFailures();
    } catch (err) {
      threw = err;
    }
    check("read fixture no-events: docs empty", res !== null && res.docs.length === 0, `threw=${JSON.stringify(threw && threw.message)} got=${JSON.stringify(res && res.docs)}`);

    check("read fixture no-events: no failures (ENOENT skip is quiet)", res !== null && res.failures.length === 0, `got=${JSON.stringify(res && res.failures)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

// ---------------------------------------------------------------- save/load/locking (isolated via temp dir + INDEX_* env)
{
  const tmpIdx = mkdtempSync(join(tmpdir(), "ss-unit-idx-"));
  const tBin = join(tmpIdx, "index.bin");
  const tMeta = join(tmpIdx, "index.meta.json");
  const tLock = join(tmpIdx, "index.lock");
  const snapIdx = snapshotEnv(["SESSION_SEARCH_INDEX_BIN", "SESSION_SEARCH_INDEX_META", "SESSION_SEARCH_INDEX_LOCK"]);
  process.env.SESSION_SEARCH_INDEX_BIN = tBin;
  process.env.SESSION_SEARCH_INDEX_META = tMeta;
  process.env.SESSION_SEARCH_INDEX_LOCK = tLock;
  // Temp paths used directly (tBin/tMeta/tLock); no shadowing.

  const fixtureDims = 4;
  const fixtureChunks = [
    { sessionId: "S1", title: "t1", sourceType: "unit", date: null, text: "hello world fixture one" },
    { sessionId: "S2", title: "t2", sourceType: "unit", date: null, text: "hello world fixture two" },
  ];
  const fixtureVectors = [
    [1, 2, 3, 4],
    [5, 6, 7, 8],
  ];

  try {
    try {
      // -- validation (throw before touching files)
      try {
        saveIndex([], [], fixtureDims);
        check("saveIndex refuses empty chunks", false, "did not throw");
      } catch (err) {
        check(
          "saveIndex refuses empty chunks",
          /refusing to publish an empty index/.test(err.message),
          `message=${JSON.stringify(err.message)}`
        );
      }
      try {
        saveIndex(
          [
            [1, 2, 3, 4],
            [5, 6],
          ],
          fixtureChunks,
          fixtureDims
        );
        check("saveIndex refuses row with wrong dims", false, "did not throw");
      } catch (err) {
        check(
          "saveIndex refuses row with wrong dims",
          /row 1 has 2 dims/.test(err.message),
          `message=${JSON.stringify(err.message)}`
        );
      }
      try {
        saveIndex(fixtureVectors, fixtureChunks, 0);
        check("saveIndex refuses dims 0", false, "did not throw");
      } catch (err) {
        check(
          "saveIndex refuses dims 0",
          /invalid dims/.test(err.message),
          `message=${JSON.stringify(err.message)}`
        );
      }
      try {
        saveIndex(fixtureVectors, fixtureChunks, -1);
        check("saveIndex refuses negative dims", false, "did not throw");
      } catch (err) {
        check(
          "saveIndex refuses negative dims",
          /invalid dims/.test(err.message),
          `message=${JSON.stringify(err.message)}`
        );
      }
      try {
        saveIndex(
          [
            [1, 2, 3, 4],
            [5, 6, 7, 8],
          ],
          [
            ...fixtureChunks,
            { sessionId: "S3", title: "t3", sourceType: "unit", date: null, text: "hello world fixture three" },
          ],
          fixtureDims
        );
        check("saveIndex refuses 2 vectors for 3 chunks", false, "did not throw");
      } catch (err) {
        check(
          "saveIndex refuses 2 vectors for 3 chunks",
          /2 vectors for 3 chunks/.test(err.message),
          `message=${JSON.stringify(err.message)}`
        );
      }
      try {
        saveIndex(
          [
            [1, 2, 3, 4],
            undefined,
          ],
          fixtureChunks,
          fixtureDims
        );
        check("saveIndex refuses row with no vector", false, "did not throw");
      } catch (err) {
        check(
          "saveIndex refuses row with no vector",
          /row 1 has no vector/.test(err.message),
          `message=${JSON.stringify(err.message)}`
        );
      }

      // -- round-trip
      let roundTripErr = null;
      try {
        saveIndex(fixtureVectors, fixtureChunks, fixtureDims);
      } catch (err) {
        roundTripErr = err;
      }
      check("saveIndex valid tiny index saves without throw", roundTripErr === null, roundTripErr ? roundTripErr.message : "");
      check("saveIndex releases lock (index.lock absent after save)", !existsSync(tLock));
      let loaded = null;
      let loadErr = null;
      try {
        loaded = loadIndex();
      } catch (err) {
        loadErr = err;
      }
      check("saveIndex round-trip loads without throw", loadErr === null, loadErr ? loadErr.message : "");
      check(
        "saveIndex round-trip preserves dims",
        loaded !== null && loaded.dims === 4,
        loaded ? `got=${loaded.dims}` : "no load"
      );
      check(
        "saveIndex round-trip preserves chunks",
        loaded !== null && JSON.stringify(loaded.chunks) === JSON.stringify(fixtureChunks),
        loaded ? `got=${JSON.stringify(loaded.chunks).slice(0, 160)}` : "no load"
      );
      check(
        "saveIndex round-trip preserves vectors",
        loaded !== null &&
          loaded.vectors.length === 8 &&
          Array.from(loaded.vectors).join(",") === "1,2,3,4,5,6,7,8",
        loaded ? `got=${Array.from(loaded.vectors).join(",")}` : "no load"
      );
      check(
        "saveIndex round-trip writes 40-char binSha1",
        loaded !== null &&
          typeof loaded.meta.binSha1 === "string" &&
          /^[0-9a-f]{40}$/.test(loaded.meta.binSha1),
        loaded ? `got=${JSON.stringify(loaded.meta.binSha1)}` : "no load"
      );
      if (loaded !== null) {
        const recomputed = sha1Of(readFileSync(tBin));
        check(
          "saveIndex round-trip binSha1 matches file bytes",
          recomputed === loaded.meta.binSha1,
          `meta=${loaded.meta.binSha1} file=${recomputed}`
        );
      } else {
        check("saveIndex round-trip binSha1 matches file bytes", false, "no load");
      }

      // -- tamper detection
      const goodBin = readFileSync(tBin);
      const tampered = Buffer.from(goodBin);
      tampered[0] = tampered[0] ^ 0xff;
      writeFileSync(tBin, tampered);
      try {
        loadIndex();
        check("loadIndex throws /disagree/ on tampered bin", false, "did not throw");
      } catch (err) {
        check(
          "loadIndex throws /disagree/ on tampered bin",
          /disagree/.test(err.message),
          `message=${JSON.stringify(err.message)}`
        );
      }
      // Clean slate for lock tests.
      saveIndex(fixtureVectors, fixtureChunks, fixtureDims);

      // -- fresh lock blocks
      const beforeBinSha = sha1Of(readFileSync(tBin));
      const beforeMetaSha = sha1Of(readFileSync(tMeta));
      writeFileSync(tLock, `test fresh ${Date.now()}\n`);
      try {
        try {
          saveIndex(fixtureVectors, fixtureChunks, fixtureDims);
          check("fresh lock blocks saveIndex", false, "did not throw");
        } catch (err) {
          check(
            "fresh lock blocks saveIndex",
            /another index publish is in progress/.test(err.message),
            `message=${JSON.stringify(err.message)}`
          );
        }
        const afterBinSha = sha1Of(readFileSync(tBin));
        const afterMetaSha = sha1Of(readFileSync(tMeta));
        check(
          "fresh lock leaves index untouched",
          beforeBinSha === afterBinSha && beforeMetaSha === afterMetaSha,
          `bin ${beforeBinSha.slice(0, 8)}->${afterBinSha.slice(0, 8)} meta ${beforeMetaSha.slice(0, 8)}->${afterMetaSha.slice(0, 8)}`
        );
      } finally {
        try {
          unlinkSync(tLock);
        } catch {
          // Already gone.
        }
      }

      // -- stale lock stolen
      writeFileSync(tLock, "test stale\n");
      const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
      utimesSync(tLock, threeHoursAgo, threeHoursAgo);
      try {
        let staleErr = null;
        try {
          saveIndex(fixtureVectors, fixtureChunks, fixtureDims);
        } catch (err) {
          staleErr = err;
        }
        check(
          "stale lock (>2h) is stolen and save succeeds",
          staleErr === null,
          staleErr ? staleErr.message : ""
        );
        check("stale lock stolen: lock released", !existsSync(tLock));
        let staleLoadOk = false;
        try {
          const reloaded = loadIndex();
          staleLoadOk =
            reloaded.dims === 4 && JSON.stringify(reloaded.chunks) === JSON.stringify(fixtureChunks);
        } catch {
          staleLoadOk = false;
        }
        check("stale lock stolen: index contains new save", staleLoadOk);
      } finally {
        try {
          unlinkSync(tLock);
        } catch {
          // Already gone.
        }
      }

      check(
        "saveIndex writes to temp paths via INDEX_* overrides",
        existsSync(tBin) && existsSync(tMeta),
        `bin=${existsSync(tBin)} meta=${existsSync(tMeta)}`
      );

      {
        const tmpModel = mkdtempSync(join(tmpdir(), "ss-unit-model-"));
        const modelFile = join(tmpModel, "fake-model.gguf");
        writeFileSync(modelFile, "fake model bytes for testing");
        const st = statSync(modelFile);
        const expectedIdentity = `${st.size}:${Math.floor(st.mtimeMs)}`;
        const snapModel = snapshotEnv(["SESSION_SEARCH_MODEL_PATH"]);
        process.env.SESSION_SEARCH_MODEL_PATH = modelFile;
        try {
          saveIndex(fixtureVectors, fixtureChunks, fixtureDims);
          const withIdentity = loadIndex();
          check(
            "saveIndex persists meta.modelIdentity from model file",
            withIdentity !== null && withIdentity.meta.modelIdentity === expectedIdentity,
            withIdentity ? `got=${JSON.stringify(withIdentity.meta.modelIdentity)} want=${expectedIdentity}` : "no load"
          );
        } finally {
          restoreEnv(snapModel);
          try { rmSync(tmpModel, { recursive: true, force: true }); } catch {}
        }
      }
      {
        const tmpModel = mkdtempSync(join(tmpdir(), "ss-unit-modelexp-"));
        const modelFile = join(tmpModel, "other-model.gguf");
        writeFileSync(modelFile, "different model bytes");
        const snapModel = snapshotEnv(["SESSION_SEARCH_MODEL_PATH"]);
        process.env.SESSION_SEARCH_MODEL_PATH = modelFile;
        try {
          saveIndex(fixtureVectors, fixtureChunks, fixtureDims, { name: "custom-model.gguf", identity: "123:456" });
          const loadedExp = loadIndex();
          check(
            "saveIndex explicit model name persisted verbatim",
            loadedExp !== null && loadedExp.meta.model === "custom-model.gguf",
            loadedExp ? `got=${JSON.stringify(loadedExp.meta.model)}` : "no load"
          );
          check(
            "saveIndex explicit model identity persisted verbatim",
            loadedExp !== null && loadedExp.meta.modelIdentity === "123:456",
            loadedExp ? `got=${JSON.stringify(loadedExp.meta.modelIdentity)}` : "no load"
          );
        } finally {
          restoreEnv(snapModel);
          try { rmSync(tmpModel, { recursive: true, force: true }); } catch {}
        }
      }
      {
        const tmpModel = mkdtempSync(join(tmpdir(), "ss-unit-modelomit-"));
        const modelFile = join(tmpModel, "live-model.gguf");
        writeFileSync(modelFile, "live model bytes");
        const snapModel = snapshotEnv(["SESSION_SEARCH_MODEL_PATH"]);
        process.env.SESSION_SEARCH_MODEL_PATH = modelFile;
        try {
          saveIndex(fixtureVectors, fixtureChunks, fixtureDims);
          const loadedOmit = loadIndex();
          check(
            "saveIndex omitted model defaults meta.model to modelName",
            loadedOmit !== null && loadedOmit.meta.model === modelName,
            loadedOmit ? `got=${JSON.stringify(loadedOmit.meta.model)} want=${JSON.stringify(modelName)}` : "no load"
          );
        } finally {
          restoreEnv(snapModel);
          try { rmSync(tmpModel, { recursive: true, force: true }); } catch {}
        }
      }
    } catch (unexpected) {
      check("save/lock block unexpected error", false, String((unexpected && unexpected.message) || unexpected));
    }
  } finally {
    restoreEnv(snapIdx);
    try { rmSync(tmpIdx, { recursive: true, force: true }); } catch {}
  }
}

// ---------------------------------------------------------------- sweepStaleTempFiles (isolated via temp index dir + INDEX_* env)
{
  const tmpSweep = mkdtempSync(join(tmpdir(), "ss-unit-sweep-"));
  const sBin = join(tmpSweep, "index.bin");
  const sMeta = join(tmpSweep, "index.meta.json");
  const snapSweep = snapshotEnv(["SESSION_SEARCH_INDEX_BIN", "SESSION_SEARCH_INDEX_META"]);
  process.env.SESSION_SEARCH_INDEX_BIN = sBin;
  process.env.SESSION_SEARCH_INDEX_META = sMeta;
  const staleBin = join(tmpSweep, "index.bin.tmp-aaa11111");
  const staleMeta = join(tmpSweep, "index.meta.json.tmp-bbb22222");
  const freshBin = join(tmpSweep, "index.bin.tmp-fresh333");
  const keepFile = join(tmpSweep, "keep-me.txt");
  writeFileSync(staleBin, "stale bin tmp");
  writeFileSync(staleMeta, "stale meta tmp");
  writeFileSync(freshBin, "fresh tmp");
  writeFileSync(keepFile, "not a tmp file");
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
  utimesSync(staleBin, old, old);
  utimesSync(staleMeta, old, old);
  utimesSync(keepFile, old, old);
  try {
    const swept = sweepStaleTempFiles();
    check("sweepStaleTempFiles returns count 2", swept === 2, `got=${swept}`);
    check("sweepStaleTempFiles removes stale tmps", !existsSync(staleBin) && !existsSync(staleMeta));
    check("sweepStaleTempFiles keeps fresh tmp", existsSync(freshBin));
    check("sweepStaleTempFiles leaves non-tmp untouched", existsSync(keepFile));
  } finally {
    restoreEnv(snapSweep);
    try { rmSync(tmpSweep, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpSweep = mkdtempSync(join(tmpdir(), "ss-unit-sweep-miss-"));
  const missingDir = join(tmpSweep, "no-such-dir");
  const snapSweep = snapshotEnv(["SESSION_SEARCH_INDEX_BIN", "SESSION_SEARCH_INDEX_META"]);
  process.env.SESSION_SEARCH_INDEX_BIN = join(missingDir, "index.bin");
  process.env.SESSION_SEARCH_INDEX_META = join(missingDir, "index.meta.json");
  try {
    check("sweepStaleTempFiles missing dir → 0", sweepStaleTempFiles() === 0);
  } finally {
    restoreEnv(snapSweep);
    try { rmSync(tmpSweep, { recursive: true, force: true }); } catch {}
  }
}

// ---------------------------------------------------------------- modelFileIdentity (isolated via temp file + MODEL_PATH env)
{
  const tmpModel = mkdtempSync(join(tmpdir(), "ss-unit-ident-"));
  const modelFile = join(tmpModel, "fake-model.gguf");
  const snap = snapshotEnv(["SESSION_SEARCH_MODEL_PATH"]);
  process.env.SESSION_SEARCH_MODEL_PATH = modelFile;
  try {
    writeFileSync(modelFile, "x");
    const idSmall = modelFileIdentity();
    writeFileSync(modelFile, "x".repeat(100));
    const idBig = modelFileIdentity();
    check("modelFileIdentity differs when size differs", idSmall !== idBig, `small=${idSmall} big=${idBig}`);
    const t0 = new Date(1700000000000);
    writeFileSync(modelFile, "fixed content here");
    utimesSync(modelFile, t0, t0);
    const id0 = modelFileIdentity();
    writeFileSync(modelFile, "fixed content here");
    utimesSync(modelFile, t0, t0);
    const idSame = modelFileIdentity();
    check("modelFileIdentity same when size+mtime same", idSame === id0, `id0=${id0} same=${idSame}`);
    utimesSync(modelFile, t0, new Date(1700000000000 + 10000));
    const idBumped = modelFileIdentity();
    check("modelFileIdentity differs when mtime differs", idBumped !== id0, `id0=${id0} bumped=${idBumped}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpModel, { recursive: true, force: true }); } catch {}
  }
}
{
  const tmpModel = mkdtempSync(join(tmpdir(), "ss-unit-ident-miss-"));
  const missing = join(tmpModel, "no-such-model.gguf");
  const snap = snapshotEnv(["SESSION_SEARCH_MODEL_PATH"]);
  process.env.SESSION_SEARCH_MODEL_PATH = missing;
  try {
    const got = modelFileIdentity();
    check("modelFileIdentity null when model missing", got === null, `got=${JSON.stringify(got)}`);
  } finally {
    restoreEnv(snap);
    try { rmSync(tmpModel, { recursive: true, force: true }); } catch {}
  }
}

// Safety: real index must be unchanged (temp isolation, no backup/restore).
{
  if (realBinSha0 === null) {
    console.log("SKIP safety: no real index.bin exists");
  } else {
    const curBinSha = existsSync(indexBinPath) ? sha1Of(readFileSync(indexBinPath)) : "<missing>";
    check("safety: real index.bin unchanged (temp isolation)", curBinSha === realBinSha0);
  }
  if (realMetaSha0 === null) {
    console.log("SKIP safety: no real index.meta.json exists");
  } else {
    const curMetaSha = existsSync(indexMetaPath) ? sha1Of(readFileSync(indexMetaPath)) : "<missing>";
    check("safety: real index.meta.json unchanged (temp isolation)", curMetaSha === realMetaSha0);
  }
}

if (failures.length > 0) {
  console.log(`\n${failures.length} failing: ${failures.join(", ")}`);
  process.exitCode = 1;
} else {
  console.log("\nall tests passed");
}
process.exit(process.exitCode || 0);
