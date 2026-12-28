// Public routes: playlists, init/media segments, .mp4 redirects, robots.txt.

import type { Env } from "./env.ts";
import * as catalog from "./catalog.ts";
import { HttpError, bytesResponse, notFound, parseRange, text } from "./http.ts";
import { ensureIndexed, failingRepeatedly, isStale, loadMeta, loadVersionMeta, queueRebuild } from "./indexing.ts";
import type { Faststart, IndexMeta } from "./vhls/indexer.ts";
import type { FileRow } from "./catalog.ts";
import { keyPrefix, masterUrl, mediaRelative, originUrl, type Route } from "./paths.ts";
import { clipPlan, parseRecord, planSegment } from "./vhls/boxes.ts";
import { passthrough, streamPlan } from "./origin.ts";

const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "public, max-age=0, must-revalidate";
const M3U8 = "application/vnd.apple.mpegurl";

const segtabCache = new Map<string, Promise<DataView>>();

function segtab(env: Env, path: string, ver: string): Promise<DataView> {
  const key = `${keyPrefix(path)}/${ver}/segtab.bin`;
  let p = segtabCache.get(key);
  if (!p) {
    p = (async () => {
      const obj = await env.INDEX.get(key);
      if (!obj) throw new HttpError(404, "no such index version");
      const b = new Uint8Array(await obj.arrayBuffer());
      return new DataView(b.buffer, b.byteOffset, b.byteLength);
    })();
    p.catch(() => segtabCache.delete(key));
    segtabCache.set(key, p);
    if (segtabCache.size > 100) segtabCache.delete(segtabCache.keys().next().value as string);
  }
  return p;
}

/**
 * Playlists can be large (a 12 h VOD at 2 s segments is ~0.9 MB) and Cloudflare doesn't
 * compress the HLS content type by default, so compress here. Setting Content-Encoding on an
 * uncompressed body makes the Workers runtime encode it.
 */
function playlistResponse(request: Request, text: string): Response {
  const body = new TextEncoder().encode(text);
  const headers = new Headers({ "Content-Type": M3U8, "Cache-Control": REVALIDATE, Vary: "Accept-Encoding" });
  const accepts = request.headers.get("Accept-Encoding") ?? "";
  if (body.length > 1024 && !request.headers.has("Range") && /\b(gzip|br)\b/.test(accepts)) {
    headers.set("Content-Encoding", /\bbr\b/.test(accepts) ? "br" : "gzip");
    return new Response(request.method === "HEAD" ? null : body, { status: 200, headers });
  }
  return bytesResponse(request, body, headers);
}

function pendingResponse() {
  return text("Index is being built, retry shortly", 503, { "Retry-After": "3", "Cache-Control": "no-store" });
}

export async function handlePublic(request: Request, env: Env, ctx: ExecutionContext, r: Route): Promise<Response> {
  switch (r.kind) {
    case "mp4": {
      const u = new URL(request.url);
      const row = await catalog.getFile(env, r.path);
      // One URL for every client: players that can play HLS are sent to it, everything else
      // (Firefox's plain <video>, Chromecast, downloads, VLC, curl) gets an MP4. ?raw opts out.
      if (!u.searchParams.has("raw") && wantsHls(request) && hlsServable(row)) {
        return new Response(null, { status: 302, headers: { Location: masterUrl(r.path) + u.search, "Cache-Control": "private, max-age=300", Vary: VARY } });
      }
      const res = await serveMp4(request, env, ctx, r.path, row);
      res.headers.set("Vary", VARY);
      return res;
    }

    case "master": {
      const meta = await ensureIndexed(env, ctx, r.path);
      if (meta === "pending") return pendingResponse();
      if (!meta) {
        const row = await catalog.getFile(env, r.path);
        return row?.status === "unsupported" ? new Response(null, { status: 302, headers: { Location: masterUrl(r.path).replace(/\.m3u8$/, ".mp4") + "?raw" } }) : notFound();
      }
      ctx.waitUntil(catalog.countPlay(env, r.path).catch(() => {}));
      const attrs = [`BANDWIDTH=${meta.bandwidth}`, `AVERAGE-BANDWIDTH=${meta.averageBandwidth}`];
      if (meta.resolution) attrs.push(`RESOLUTION=${meta.resolution}`);
      if (meta.codecs) attrs.push(`CODECS="${meta.codecs}"`);
      const body = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS", `#EXT-X-STREAM-INF:${attrs.join(",")}`, mediaRelative(r.path), ""].join("\n");
      return playlistResponse(request, body);
    }

    case "media": {
      const meta = await ensureIndexed(env, ctx, r.path);
      if (meta === "pending") return pendingResponse();
      if (!meta) return notFound();
      const obj = await env.INDEX.get(`${keyPrefix(r.path)}/${meta.version}/index.m3u8`);
      if (!obj) return notFound();
      return playlistResponse(request, await obj.text());
    }

    case "init": {
      const obj = await env.INDEX.get(`${keyPrefix(r.path)}/${r.ver}/init.mp4`);
      if (!obj) return notFound();
      return bytesResponse(request, new Uint8Array(await obj.arrayBuffer()), new Headers({ "Content-Type": "video/mp4", "Cache-Control": IMMUTABLE }));
    }

    case "segment":
      return serveSegment(request, env, r.path, r.ver, r.n);
  }
}

// Segments are never stored or cached at the edge: each request assembles its segment from the
// index in R2 and streams the media bytes straight from the origin. (Caching or prefetching
// segments in Cloudflare's cache would mean serving origin-hosted video from the CDN, which
// Cloudflare's self-serve terms don't allow.)

type Built = { headers: Headers; length: number; plan: ReturnType<typeof planSegment>; srcStart: number };

async function buildSegment(env: Env, path: string, ver: string, n: number): Promise<Built | null> {
  const current = await loadMeta(env, path);
  if (!current) return null;
  // A retired version (e.g. older segmenting) keeps serving during its grace period, but only
  // while the source file is unchanged: a version for different origin bytes would be wrong.
  const meta = current.version === ver ? current : await loadVersionMeta(env, path, ver);
  if (!meta || meta.etag !== current.etag || meta.size !== current.size) return null;
  const tab = await segtab(env, path, ver);
  if (n < 0 || n >= tab.getUint32(0)) return null;
  const recOffset = Number(tab.getBigUint64(4 + n * 12));
  const recLength = tab.getUint32(4 + n * 12 + 8);
  const recObj = await env.INDEX.get(`${keyPrefix(path)}/${ver}/segments.bin`, { range: { offset: recOffset, length: recLength } });
  if (!recObj) return null;
  const rec = parseRecord(new Uint8Array(await recObj.arrayBuffer()), meta.tracks.length);
  const plan = planSegment(n, meta.tracks.map((t) => t.id), rec);
  const length = plan.reduce((a, p) => a + ("bytes" in p ? p.bytes.length : p.src[1] - p.src[0]), 0);
  const headers = new Headers({ "Content-Type": "video/mp4", "Cache-Control": IMMUTABLE, "Accept-Ranges": "bytes" });
  return { headers, length, plan, srcStart: rec.srcStart };
}

async function serveSegment(request: Request, env: Env, path: string, ver: string, n: number): Promise<Response> {
  const built = await buildSegment(env, path, ver, n);
  if (!built) return notFound();
  const { headers, length, plan, srcStart } = built;
  const range = parseRange(request.headers.get("Range"), length);
  if (range === "bad") {
    headers.set("Content-Range", `bytes */${length}`);
    return new Response(null, { status: 416, headers });
  }
  if (range) headers.set("Content-Range", `bytes ${range[0]}-${range[1]}/${length}`);
  const status = range ? 206 : 200;
  if (request.method === "HEAD") {
    headers.set("Content-Length", String(range ? range[1] - range[0] + 1 : length));
    return new Response(null, { status, headers });
  }

  const { body, length: bodyLength } = await streamPlan(originUrl(env, path), srcStart, range ? clipPlan(plan, range[0], range[1]) : plan);
  headers.set("Content-Length", String(bodyLength));
  return new Response(body, { status, headers });
}

// ---------------------------------------------------------------- .mp4: HLS or MP4 per client

// The answer for a .mp4 URL depends on these, so no cache may hand one client's answer to another.
const VARY = "User-Agent, Sec-Fetch-Dest";

/**
 * True for requests from something that plays HLS: hls.js (a fetch/XHR, Sec-Fetch-Dest: empty),
 * Apple's media stack (iPhone, iPad, Mac, AirPlay, which identifies itself as AppleCoreMedia),
 * or a <video> element in a browser with built-in HLS. Unknown requesters get the MP4, so the
 * failure mode is "what the archive serves today", never a broken player.
 */
export function wantsHls(request: Request): boolean {
  const ua = request.headers.get("User-Agent") ?? "";
  const dest = request.headers.get("Sec-Fetch-Dest");
  if (/CrKey/.test(ua)) return false; // Chromecast receiver: the player tells it to expect video/mp4
  if (/^AppleCoreMedia\//.test(ua)) return true;
  if (dest === "empty") return true;
  if (dest === "video" || dest === "audio") return nativeHls(ua);
  return false; // tabs and downloads (document), tools without Sec-Fetch headers
}

function nativeHls(ua: string): boolean {
  if (/iPhone|iPad|iPod/.test(ua)) return true; // every iOS browser is WebKit
  if (/Firefox\//.test(ua)) return false;
  if (/Android/.test(ua) && /Chrome\//.test(ua)) return true; // Android Chromium has had HLS for years
  const chrome = /(?:Chrome|Chromium)\/(\d+)/.exec(ua);
  if (chrome) return Number(chrome[1]) >= 142; // desktop Chrome/Edge: built-in HLS since 142
  return /Version\/\d+[\d.]* (?:Mobile\/\S+ )?Safari\//.test(ua); // Safari (incl. iPadOS's desktop UA)
}

// Files that failed or can't be indexed get the MP4 instead: never worse than the archive. A play
// of a failed file below the retry limit queues a retry in the background (see serveMp4), so a
// passing failure recovers on the next play without anyone being sent to a playlist that 404s.
const hlsServable = (row: FileRow | null) => !row || (row.status !== "unsupported" && row.status !== "gone" && row.status !== "failed");

async function serveMp4(request: Request, env: Env, ctx: ExecutionContext, path: string, row: FileRow | null): Promise<Response> {
  const url = originUrl(env, path);
  const meta = await loadMeta(env, path);
  if (meta?.faststart) {
    const res = await serveFaststart(request, env, path, meta, meta.faststart);
    if (res) return res;
    // the origin file changed under the index: serve it as-is and re-index
    ctx.waitUntil(queueRebuild(env, path).catch(() => {}));
  } else if (meta) {
    // indexed before faststart existed (or the file can't have one): rebuild if it's out of date
    if (isStale(env, meta)) ctx.waitUntil(queueRebuild(env, path).catch(() => {}));
  } else if (row && (row.status === "new" || (row.status === "failed" && !failingRepeatedly(row)))) {
    // not indexed yet, or failed but not repeatedly: index it in the background so the next
    // play gets HLS and the faststart MP4 (the status check makes one play claim it)
    const claimed = await env.DB.prepare("UPDATE files SET status = 'queued', status_at = ? WHERE path = ? AND status = ?").bind(Date.now(), path, row.status).run();
    if ((claimed.meta.changes ?? 0) === 1) ctx.waitUntil(env.INDEX_QUEUE.send({ path, reason: row.status === "new" ? "mp4 play" : "retry (played)" }));
  }
  return passthrough(request, url);
}

/**
 * The virtual faststart MP4: [head.bin from R2][the origin's mdat, by Range]. Returns null when
 * the head is missing or the origin no longer matches the index (caller falls back).
 */
async function serveFaststart(request: Request, env: Env, path: string, meta: IndexMeta, f: Faststart): Promise<Response | null> {
  const total = f.size;
  const headers = new Headers({
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    ETag: `"fs-${meta.version}"`,
    "Cache-Control": "public, max-age=86400",
    "X-Buffalo": "faststart",
  });
  const range = parseRange(request.headers.get("Range"), total);
  if (range === "bad") {
    headers.set("Content-Range", `bytes */${total}`);
    return new Response(null, { status: 416, headers });
  }
  const [start, end] = range ?? [0, total - 1];
  const length = end - start + 1;
  headers.set("Content-Length", String(length));
  if (range) headers.set("Content-Range", `bytes ${start}-${end}/${total}`);
  const status = range ? 206 : 200;
  if (request.method === "HEAD") return new Response(null, { status, headers });

  const bodies: ReadableStream[] = [];
  if (start < f.headLen) {
    const hEnd = Math.min(end, f.headLen - 1);
    const obj = await env.INDEX.get(`${keyPrefix(path)}/${meta.version}/head.bin`, { range: { offset: start, length: hEnd - start + 1 } });
    if (!obj) return null;
    bodies.push(obj.body);
  }
  if (end >= f.headLen) {
    const oStart = f.mdatStart + Math.max(start, f.headLen) - f.headLen;
    const oEnd = f.mdatStart + end - f.headLen;
    const o = await fetch(originUrl(env, path), { headers: { Range: `bytes=${oStart}-${oEnd}` } });
    if (o.status !== 206 || o.headers.get("Content-Range") !== `bytes ${oStart}-${oEnd}/${meta.size}`) {
      await o.body?.cancel().catch(() => {});
      for (const b of bodies) await b.cancel().catch(() => {});
      return null;
    }
    bodies.push(o.body!);
  }
  const { readable, writable } = new FixedLengthStream(length);
  void (async () => {
    try {
      for (const b of bodies) await b.pipeTo(writable, { preventClose: true });
      await writable.close();
    } catch (e) {
      // the viewer hung up (players routinely drop "bytes=0-" once they have the moov)
      for (const b of bodies) b.cancel().catch(() => {});
      writable.abort(e).catch(() => {});
    }
  })();
  return new Response(readable, { status, headers });
}

export const robots = () => text("User-agent: *\nDisallow: /\n", 200, { "Cache-Control": "public, max-age=86400" });
