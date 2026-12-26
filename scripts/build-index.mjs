import { existsSync } from "node:fs";
import { extRoot, modelName, DATA_ORIGIN } from "../lib/paths.mjs";
import { readAllDocsWithFailures, resolveSourcePaths } from "../lib/read.mjs";
import { chunkText, chunkKey, sha1 } from "../lib/chunk.mjs";
import { embedDocuments, disposeEmbedder } from "../lib/embed.mjs";
import { loadIndex, saveIndex, assertSafeToPublish, modelFileIdentity, resolveIndexPaths, shouldFullReembed, chunksUnchanged, restoreStoredTitles, sweepStaleTempFiles, formatDoneLine, partialWarningSuffix } from "../lib/store.mjs";

function buildChunks(docs) {
  const chunks = [];
  for (const doc of docs) {
    const parts = chunkText(doc.text);
    parts.forEach((text, i) => {
      chunks.push({
        key: chunkKey(doc.sessionId, doc.sourceType, doc.sourceId, i),
        hash: sha1(text),
        sessionId: doc.sessionId,
        title: doc.title,
        sourceType: doc.sourceType,
        date: doc.date,
        text,
        origin: doc.origin,
      });
    });
  }
  return chunks;
}

async function main() {
  process.chdir(extRoot);
  sweepStaleTempFiles();
  const {
    docs,
    failures,
    titleSourceAvailable,
    sessionsReadable,
    sessionsReadFailed,
    turnsReadFailed,
    checkpointsReadable,
    storeReadable,
    storeDbAbsent,
  } = readAllDocsWithFailures();
  console.log(`sources: ${docs.length} documents`);
  const chunks = buildChunks(docs);
  console.log(`chunks: ${chunks.length}`);

  // Capture once: a mid-build model-file replacement must not bless old vectors.
  const buildModel = { name: modelName, identity: modelFileIdentity() };
  let old = null;
  if (existsSync(resolveIndexPaths().meta)) {
    try {
      old = loadIndex();
      if (old && old.meta.model !== modelName) {
        console.log(
          `model changed (${old.meta.model} -> ${modelName}), full re-embed`
        );
        old = null;
      }
      // Same-name weight swap: basename and dims can't see it, size+mtime can.
      // Runs before the unchanged fast-path below so a swap is never skipped.
      if (shouldFullReembed(old && old.meta, buildModel.identity)) {
        console.log("model file changed (size/mtime), full re-embed");
        old = null;
      }
    } catch (err) {
      console.log(`old index unreadable, rebuilding: ${err.message}`);
    }
  }

  // Outage handling runs before the publish guard so carried chunks count
  // as publishable content when a source produced no documents at all.
  // An absent store DB is different from an unreadable one: absent means
  // the source is gone, so the index converges to the remaining sources
  // instead of carrying stored chunks forever.
  if (old) {
    // When a title source is unavailable, docs from it carry the placeholder
    // title. Keep stored titles instead of republishing placeholders over
    // them; renames apply again once the source reads.
    if (!titleSourceAvailable || !storeReadable) {
      const kept = restoreStoredTitles(chunks, old.chunks, {
        restoreDataTitles: !titleSourceAvailable,
        restoreStoreTitles: !sessionsReadable && !storeDbAbsent,
      });
      if (kept > 0) {
        console.log(`kept stored titles for ${kept} chunk(s): title source unavailable`);
      }
    }
    // Session-store docs vanish when their table cannot be read. Carry
    // stored chunks forward per failed table only (summaries<-sessions
    // read failure, turns<-turns read failure, checkpoint-*<-checkpoints
    // read failure) instead of publishing an index without them; content
    // from tables that read fine (or are absent: schema drift) still drops
    // when it was deleted. They return naturally once the store reads again.
    // The :turn- key check guards legacy chunks, which have no origin field
    // and would otherwise be misclassified as turn chunks.
    if (!storeReadable && !storeDbAbsent) {
      const present = new Set(chunks.map((c) => c.key));
      // Mirror the reader's session+text dedupe: never carry a chunk whose
      // text the freshly derived chunks already index under another key.
      const presentText = new Set(chunks.map((c) => `${c.sessionId}\n${c.hash}`));
      let carried = 0;
      for (const oc of old.chunks) {
        if (present.has(oc.key)) continue;
        if (presentText.has(`${oc.sessionId}\n${oc.hash}`)) continue;
        const carry =
          (sessionsReadFailed && oc.sourceType === "summary") ||
          (turnsReadFailed &&
            oc.origin !== DATA_ORIGIN &&
            oc.key.includes(":turn-") &&
            (oc.sourceType === "user-message" || oc.sourceType === "assistant-message")) ||
          (!checkpointsReadable && oc.sourceType.startsWith("checkpoint-"));
        if (carry) {
          chunks.push({ ...oc });
          present.add(oc.key);
          presentText.add(`${oc.sessionId}\n${oc.hash}`);
          carried++;
        }
      }
      if (carried > 0) {
        console.log(`kept stored chunks for ${carried} chunk(s): session store unavailable`);
        failures.push({
          source: resolveSourcePaths().sessionStore,
          reason: `${carried} stored chunk(s) kept: session store unavailable`,
        });
      }
    }
  }

  // Publishing while the events source failed to read (and produced no
  // events docs) would silently drop every events chunk from the index;
  // refuse instead (the previous index stays untouched). An absent/empty
  // events source with no read failure still converges.
  const eventsStateDir = resolveSourcePaths().stateDir;
  const eventsReadFailed = failures.some(
    (f) =>
      f.code === "unreadable" &&
      (f.source === eventsStateDir || f.source.endsWith("events.jsonl"))
  );
  const derivedDataDocs = docs.some((d) => d.origin === DATA_ORIGIN);
  // Legacy chunks (pre-origin indexes) have no origin field; classify by
  // source type + key shape instead (events ids never look like turn-N).
  const isDataChunk = (c) =>
    c.origin === DATA_ORIGIN ||
    (c.origin === undefined &&
      !c.key.includes(":turn-") &&
      (c.sourceType === "user-message" || c.sourceType === "assistant-message"));
  const oldHasDataChunks = old ? old.chunks.some(isDataChunk) : false;
  const eventsLossRefuse = eventsReadFailed && !derivedDataDocs && oldHasDataChunks;
  assertSafeToPublish({
    docsCount: eventsLossRefuse ? 0 : chunks.length,
    failures,
    oldChunks: old ? old.chunks.length : 0,
  });
  if (failures.length > 0) {
    console.log(`WARNING: partial index — ${failures.length} source problem(s):`);
    for (const f of failures) console.log(`WARNING:   ${f.source}: ${f.reason}`);
  }
  if (!titleSourceAvailable && docs.some((d) => d.origin === DATA_ORIGIN)) {
    console.log("WARNING: title source (data.db) unavailable — event chunks may carry placeholder titles");
  }

  const oldByKey = new Map();
  if (old) {
    old.chunks.forEach((c, i) => {
      oldByKey.set(c.key, {
        hash: c.hash,
        vector: old.vectors.slice(i * old.dims, (i + 1) * old.dims),
      });
    });
  }

  const unchanged = old && chunksUnchanged(old.chunks, chunks);
  if (unchanged) {
    console.log(`nothing changed, index untouched${partialWarningSuffix(failures)}`);
    return;
  }

  const vectors = new Array(chunks.length);
  const toEmbed = [];
  const toEmbedAt = [];
  for (let i = 0; i < chunks.length; i++) {
    const prev = oldByKey.get(chunks[i].key);
    if (prev && prev.hash === chunks[i].hash) {
      vectors[i] = Array.from(prev.vector);
    } else {
      toEmbed.push(chunks[i].text);
      toEmbedAt.push(i);
    }
  }
  console.log(
    `reuse: ${chunks.length - toEmbed.length}, embed: ${toEmbed.length}`
  );

  const onProgress = (done, total) => {
    if (done % 25 === 0 || done === total)
      console.log(`embedded ${done}/${total}`);
  };
  if (toEmbed.length > 0) {
    const fresh = await embedDocuments(toEmbed, onProgress);
    fresh.forEach((v, j) => {
      vectors[toEmbedAt[j]] = v;
    });
  }

  // Note: no mixed-dims re-embed branch. Mixed rows can only arise from an
  // inconsistent embedder (a model swap forces old=null above, so reuse
  // always matches fresh); re-embedding with the same model could not fix
  // it, so saveIndex's per-row validation fails loudly instead.
  await disposeEmbedder();

  // Unreachable (docs>0 implies chunks>0), but refuse with the friendly
  // message instead of a TypeError if it ever happens.
  if (vectors.length === 0) saveIndex([], [], 0);
  const dims = vectors[0].length;
  saveIndex(vectors, chunks, dims, buildModel);
  console.log(formatDoneLine(chunks.length, dims, failures));
}

main().catch((err) => {
  console.error(`build failed: ${err.message}`);
  process.exitCode = 1;
});
