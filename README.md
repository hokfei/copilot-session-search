# session-search

Local, private semantic search over your own past Copilot sessions, as a
GitHub Copilot app extension. Everything runs on your machine: no network at
query time, no API keys.

## How it works

```
session stores ──read──▶ docs ──chunk──▶ embed each ──▶ index.bin + index.meta.json
(read-only)        (1500 chars,   (Qwen3-Embedding-0.6B,
                    200 overlap)   1024 dims, local GGUF)

query ──embed──▶ dot product over all vectors ──▶ full ranked list ──▶ 2 per session, then fill to limit (soft cap)
```

Sources read (all read-only, rows under 40 chars skipped):

- `~/.copilot/session-state/*/events.jsonl` — your and the assistant's messages
- `~/.copilot/session-store.db` — turns, summaries and checkpoints, when present
- `~/.copilot/data.db` — session titles and dates

## Setup

Requires Node 22.5+ (uses `node:sqlite`).

```bash
cd ~/.copilot/extensions/session-search

# 1. Install (downloads prebuilt llama.cpp binaries, no compiler needed)
npm install
node ./node_modules/node-llama-cpp/dist/cli/cli.js postinstall

# 2. Get the embedding model (~640 MB)
curl -L -o models/Qwen3-Embedding-0.6B-Q8_0.gguf \
  https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf
```

PowerShell:

```powershell
Invoke-WebRequest -Uri "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf" `
  -OutFile "models\Qwen3-Embedding-0.6B-Q8_0.gguf"
```

Or point `SESSION_SEARCH_MODEL_PATH` at a model you already have.

Test/fixture overrides (used by `npm run test:unit`, rarely needed otherwise):
`SESSION_SEARCH_INDEX_BIN`, `SESSION_SEARCH_INDEX_META`,
`SESSION_SEARCH_INDEX_LOCK` relocate the published index;
`SESSION_SEARCH_SESSION_STORE_DB`, `SESSION_SEARCH_DATA_DB`,
`SESSION_SEARCH_STATE_DIR` relocate the read sources.

```bash
# 3. Build the index
npm run build

# 4. Restart the Copilot app so it loads the extension
```

## Tools

| Tool | Purpose |
| ---- | ------- |
| `search_sessions` | Search past sessions by meaning (`query`, `limit` default 5, max 15). |
| `reindex_sessions` | Rebuild the index from current stores and drop the in-memory cache. |

## Reindexing

- Ask the assistant to call `reindex_sessions`, or run `npm run build` here.
- If a build is killed mid-publish, delete `index.lock` to unblock the next
  run (stale locks also auto-clear after 2h).
- Indexing is incremental: unchanged chunks reuse their stored vectors, and if
  nothing changed no files are written.
- For an hourly refresh: `npm run schedule` registers an OS scheduled task
  (Windows Task Scheduler, or prints a cron line elsewhere) that runs
  `scripts/daily-reindex.mjs`. A `last-run.txt` hour stamp guarantees it
  never runs twice in one hour.

## Tests

```bash
npm test            # live self-consistency checks (needs the model + index)
npm run test:unit   # offline fixture tests, no model needed
```

`npm test` runs generic self-consistency checks against your own index
(result shape, score ordering, fill to limit, limit clamp, chunk
round-trip); per-session diversity is pinned by the starvation fixture in
`npm run test:unit`.

## Layout

```
extension.mjs          entry point, registers the two tools
lib/paths.mjs          path resolution (relative, no hardcoded usernames)
lib/read.mjs           read-only session store readers
lib/chunk.mjs          sliding-window chunking + keying/hashing
lib/embed.mjs          local embedding (lazy-loaded, L2-normalized)
lib/store.mjs          index persistence + publish lock/guards/sweep
lib/search.mjs         brute-force dot-product search + soft per-session cap
scripts/build-index.mjs    incremental index builder
scripts/test-search.mjs    self-consistency tests
scripts/test-unit.mjs      offline fixture tests
scripts/daily-reindex.mjs  once-an-hour guard + rebuild
scripts/schedule-daily.mjs OS scheduler registration
index.bin              vectors (generated, gitignored)
index.meta.json        chunk metadata (generated, gitignored)
index.lock             publish lock (transient, gitignored)
```

## Future improvements

Each item is a self-contained prompt. To use one, ask Copilot: "Implement
future improvement 1 from the README."

- Do one item per branch, and remove it from this list in the same change.
- "Suggested approach" is a starting point, not a specification. A simpler
  change that meets "Done when" is fine.

### 1. Refresh titles when only the title changed

**Problem.** `scripts/build-index.mjs` treats the index as unchanged when every
chunk has the same key and text hash. If a session is only renamed, the build
writes nothing and results show the old title until some other text changes.

**Suggested approach.** Include `title` in the `unchanged` comparison. Text
hashes stay the same, so vectors are reused and nothing is embedded again. Leave
`date` out: it can fall back to the log file's modified time, which would cause
needless rewrites. Moving the comparison into a small function in
`lib/store.mjs` lets it be tested without the model.

**Done when.** A unit test shows that a changed title counts as a change and
identical chunks do not. After renaming a session, `npm run build` reports
`embed: 0` if no other text changed, and search shows the new title.

## License

MIT
