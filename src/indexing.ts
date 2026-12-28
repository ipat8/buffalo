// Indexing a source file into R2, plus the lazy "index on first play" path.
//
// R2 layout per source file (prefix = keyPrefix(path)):
//   <prefix>/meta.json                 pointer to the current version (written last)
//   <prefix>/<ver>/meta.json           that version's meta (lets a retired version keep serving)
//   <prefix>/<ver>/segments.bin        segment records
//   <prefix>/<ver>/segtab.bin          record offsets
//   <prefix>/<ver>/init.mp4
//   <prefix>/<ver>/index.m3u8          media playlist (URIs relative to <name>.hls/)

import type { Env } from "./env.ts";
import * as catalog from "./catalog.ts";
import { keyPrefix, originUrl } from "./paths.ts";
import { probe, rangeSource } from "./origin.ts";
import { indexMp4, versionToken, UnsupportedFile, INDEX_FORMAT, type IndexMeta } from "./vhls/indexer.ts";

const META_TTL_MS = 30_000;
/** Replaced index versions stay servable this long, so viewers on the old playlist keep playing. */
export const RETIRE_GRACE_MS = 24 * 3600_000;

export const segmentSeconds = (env: Env) => Number(env.SEGMENT_SECONDS) || 6;
const metaCache = new Map<string, { at: number; meta: IndexMeta | null }>();

/** Current index metadata for a file, or null if it isn't indexed. Cached briefly per isolate. */
export async function loadMeta(env: Env, path: string, fresh = false): Promise<IndexMeta | null> {
  const hit = metaCache.get(path);
  if (!fresh && hit && Date.now() - hit.at < META_TTL_MS && hit.meta) return hit.meta;
  const obj = await env.INDEX.get(`${keyPrefix(path)}/meta.json`);
  const meta = obj ? ((await obj.json()) as IndexMeta) : null;
  metaCache.set(path, { at: Date.now(), meta });
  if (metaCache.size > 500) metaCache.delete(metaCache.keys().next().value as string);
  return meta;
}

const versionMetaCache = new Map<string, Promise<IndexMeta | null>>();

/** Meta of a specific stored version (current or retired), or null if it no longer exists. */
export function loadVersionMeta(env: Env, path: string, version: string): Promise<IndexMeta | null> {
  const key = `${keyPrefix(path)}/${version}/meta.json`;
  let p = versionMetaCache.get(key);
  if (!p) {
    p = env.INDEX.get(key).then((o) => (o ? (o.json() as Promise<IndexMeta>) : null));
    p.then((m) => { if (!m) versionMetaCache.delete(key); }, () => versionMetaCache.delete(key));
    versionMetaCache.set(key, p);
    if (versionMetaCache.size > 200) versionMetaCache.delete(versionMetaCache.keys().next().value as string);
  }
  return p;
}

/** True when an index was built with different segmenting than the current configuration. */
export const isStale = (env: Env, meta: IndexMeta) => meta.segmentSeconds !== segmentSeconds(env) || meta.format !== INDEX_FORMAT;

export type IndexOutcome = { ok: true; meta: IndexMeta; ms: number } | { ok: false; error: string; unsupported: boolean } | { ok: false; locked: true };

/** Indexes one file if nobody else is. Safe to call from fetch, queue and admin handlers. */
export async function indexFile(env: Env, path: string, reason: string): Promise<IndexOutcome> {
  await catalog.ensureFile(env, path);
  if (!(await catalog.tryLock(env, path))) return { ok: false, locked: true };
  const t0 = Date.now();
  const url = originUrl(env, path);
  try {
    const p = await probe(url);
    if (!p) throw new UnsupportedFile("not found at origin");
    const target = segmentSeconds(env);
    const version = await versionToken(p.etag, p.size, target);
    const prefix = keyPrefix(path);
    const previous = await loadMeta(env, path, true);
    const res = await indexMp4(rangeSource(url, p), { srcUrl: url, etag: p.etag, version, targetSeconds: target });

    // segments.bin is streamed to R2 as pass 2 produces it (known length, flat memory)
    const { readable, writable } = new FixedLengthStream(res.segmentsLength);
    const put = env.INDEX.put(`${prefix}/${version}/segments.bin`, readable);
    const w = writable.getWriter();
    try {
      await res.writeSegments((c) => w.write(c));
      await w.close();
    } catch (e) {
      await w.abort(e).catch(() => {});
      throw e;
    }
    await put;
    // head.bin: ftyp + moov with shifted chunk offsets, for the faststart MP4. Streamed the same
    // way; it patches the moov in place, which is why it runs only after segments.bin is done.
    if (res.meta.faststart) {
      const fs = new FixedLengthStream(res.meta.faststart.headLen);
      const headPut = env.INDEX.put(`${prefix}/${version}/head.bin`, fs.readable);
      const hw = fs.writable.getWriter();
      try {
        await res.writeFaststart((c) => hw.write(c));
        await hw.close();
      } catch (e) {
        await hw.abort(e).catch(() => {});
        throw e;
      }
      await headPut;
    }
    await Promise.all([
      env.INDEX.put(`${prefix}/${version}/segtab.bin`, res.segtab),
      env.INDEX.put(`${prefix}/${version}/init.mp4`, res.init, { httpMetadata: { contentType: "video/mp4" } }),
      env.INDEX.put(`${prefix}/${version}/index.m3u8`, res.playlist, { httpMetadata: { contentType: "application/vnd.apple.mpegurl" } }),
      env.INDEX.put(`${prefix}/${version}/meta.json`, JSON.stringify(res.meta), { httpMetadata: { contentType: "application/json" } }),
    ]);
    // the pointer goes last, so readers never see a half-written version
    await env.INDEX.put(`${prefix}/meta.json`, JSON.stringify(res.meta), { httpMetadata: { contentType: "application/json" } });
    metaCache.set(path, { at: Date.now(), meta: res.meta });
    if (previous && previous.version !== version) {
      // Keep the old version servable for a grace period (deleted later by the cron). Indexes
      // written before per-version meta existed get theirs now, so they can keep serving too.
      await env.INDEX.put(`${prefix}/${previous.version}/meta.json`, JSON.stringify(previous), { httpMetadata: { contentType: "application/json" } });
      await env.DB.prepare("INSERT OR REPLACE INTO retired_versions (path, version, retired_at) VALUES (?, ?, ?)").bind(path, previous.version, Date.now()).run();
    }
    await env.DB.prepare("DELETE FROM retired_versions WHERE path = ? AND version = ?").bind(path, version).run();

    const ms = Date.now() - t0;
    await catalog.markReady(env, path, res.meta, ms);
    await catalog.event(env, "indexed", path, `${reason}: ${res.meta.segments} segments, ${(res.meta.indexBytes / 1e6).toFixed(1)} MB in ${ms} ms`);
    return { ok: true, meta: res.meta, ms };
  } catch (e) {
    const unsupported = e instanceof UnsupportedFile;
    const error = (e as Error).message ?? String(e);
    await catalog.markFailed(env, path, error, unsupported);
    await catalog.event(env, unsupported ? "unsupported" : "failed", path, `${reason}: ${error}`);
    return { ok: false, error, unsupported };
  }
}

/** Deletes retired versions whose grace period is over. Returns how many were removed. */
export async function pruneRetired(env: Env, limit = 25): Promise<number> {
  const rows = (
    await env.DB.prepare("SELECT path, version FROM retired_versions WHERE retired_at < ? LIMIT ?").bind(Date.now() - RETIRE_GRACE_MS, limit).all<{ path: string; version: string }>()
  ).results;
  for (const r of rows) {
    const current = await loadMeta(env, r.path, true);
    if (current?.version !== r.version) await deleteVersion(env, r.path, r.version); // never delete the live version
    await env.DB.prepare("DELETE FROM retired_versions WHERE path = ? AND version = ?").bind(r.path, r.version).run();
  }
  return rows.length;
}

async function deleteVersion(env: Env, path: string, version: string) {
  const prefix = `${keyPrefix(path)}/${version}/`;
  let cursor: string | undefined;
  do {
    const list = await env.INDEX.list({ prefix, cursor });
    if (list.objects.length) await env.INDEX.delete(list.objects.map((o) => o.key));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
}

/** Removes every stored object for a file and resets its catalog row. */
export async function deleteIndex(env: Env, path: string): Promise<void> {
  const prefix = `${keyPrefix(path)}/`;
  let cursor: string | undefined;
  do {
    const list = await env.INDEX.list({ prefix, cursor });
    if (list.objects.length) await env.INDEX.delete(list.objects.map((o) => o.key));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  metaCache.delete(path);
  await env.DB.prepare("DELETE FROM retired_versions WHERE path = ?").bind(path).run();
  await catalog.clearIndex(env, path);
}

/** Queues a re-index of a ready file once (a no-op if it's already queued or indexing). */
export async function queueRebuild(env: Env, path: string): Promise<void> {
  const r = await env.DB.prepare("UPDATE files SET status = 'queued', status_at = ? WHERE path = ? AND status = 'ready'").bind(Date.now(), path).run();
  if ((r.meta.changes ?? 0) === 1) await env.INDEX_QUEUE.send({ path, reason: "resegment (played)" });
}

/** Failed 3+ times, the last within an hour: not worth retrying on every play. */
export const failingRepeatedly = (row: catalog.FileRow) => row.status === "failed" && row.attempts >= 3 && Date.now() - row.status_at < 3600_000;

const LAZY_WAIT_MS = 25_000;

/**
 * Index-on-first-play. Returns the meta, null if the file doesn't exist / can't be indexed,
 * or "pending" if another request is indexing it and it didn't finish within the wait.
 */
export async function ensureIndexed(env: Env, ctx: ExecutionContext, path: string): Promise<IndexMeta | null | "pending"> {
  const meta = await loadMeta(env, path);
  if (meta) {
    // Built with older segmenting: keep serving it, and queue a rebuild in the background.
    if (isStale(env, meta)) ctx.waitUntil(queueRebuild(env, path).catch(() => {}));
    return meta;
  }
  const row = await catalog.getFile(env, path);
  if (row?.status === "unsupported" || row?.status === "gone") return null;
  if (row && failingRepeatedly(row)) return null;
  if (!row) {
    // unknown file: confirm it exists before creating a row (keeps junk paths out of the catalog)
    const p = await probe(originUrl(env, path)).catch(() => null);
    if (!p) return null;
  }

  const run = indexFile(env, path, "first play");
  ctx.waitUntil(run.then(() => undefined)); // keep going even if this viewer disconnects
  const out = await run;
  if (out.ok) return out.meta;
  if (!("locked" in out)) return null;

  // someone else is indexing: wait for their result
  const deadline = Date.now() + LAZY_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    const m = await loadMeta(env, path, true);
    if (m) return m;
    const st = await catalog.getFile(env, path);
    if (st && st.status !== "indexing" && st.status !== "queued" && st.status !== "new") return st.status === "ready" ? loadMeta(env, path, true) : null;
  }
  return "pending";
}
