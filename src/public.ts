// Public routes: playlists, init/media segments, .mp4 redirects, robots.txt.

import type { Env } from "./env.ts";
import { origin } from "./env.ts";
import * as catalog from "./catalog.ts";
import { HttpError, bytesResponse, notFound, parseRange, text } from "./http.ts";
import { ensureIndexed, isStale, loadMeta, loadVersionMeta, queueRebuild } from "./indexing.ts";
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
      return serveSegment(request, env, ctx, r.path, r.ver, r.n);
  }
}

// Segments ahead of the one requested that get warmed in the cache in the background. The
// origin spends ~0.45 s before the first byte of every Range request, whatever its size, so a
// player fetching short segments one at a time pays that on each; warming a few ahead in
// parallel turns its next requests into cache hits. A player that stops early wastes at most
// PREFETCH segments of origin bytes.
const PREFETCH = 3;
// Segment fills in progress in this isolate, so a request for a segment that's already being
// fetched (by a prefetch or another viewer) waits for it rather than hitting the origin twice.
const inflight = new Map<string, Promise<boolean>>();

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

function segmentKey(request: Request, n: number): Request {
  const u = new URL(request.url);
  u.search = "";
  u.pathname = u.pathname.replace(/\/f\/\d+\.m4s$/, `/f/${n}.m4s`);
  return new Request(u.toString(), { method: "GET" });
}

// Fetch segment n from the origin into the cache, unless it's already there or on its way.
// Resolves true once it's cached, false if the segment doesn't exist or the fill failed.
function fill(env: Env, path: string, ver: string, n: number, key: Request): Promise<boolean> {
  let p = inflight.get(key.url);
  if (p) return p;
  p = (async () => {
    if (await caches.default.match(key)) return true;
    const built = await buildSegment(env, path, ver, n);
    if (!built) return false;
    const { body, length } = await streamPlan(originUrl(origin(env), path), built.srcStart, built.plan);
    built.headers.set("Content-Length", String(length));
    await caches.default.put(key, new Response(body, { headers: built.headers }));
    return true;
  })().catch(() => false).finally(() => inflight.delete(key.url));
  inflight.set(key.url, p);
  return p;
}

function prefetch(env: Env, ctx: ExecutionContext, request: Request, path: string, ver: string, n: number) {
  for (let k = 1; k <= PREFETCH; k++) ctx.waitUntil(fill(env, path, ver, n + k, segmentKey(request, n + k)));
}

async function serveSegment(request: Request, env: Env, ctx: ExecutionContext, path: string, ver: string, n: number): Promise<Response> {
  const cache = caches.default;
  const cacheKey = segmentKey(request, n);
  const wantsRange = request.headers.has("Range");
  if (request.method === "GET") prefetch(env, ctx, request, path, ver, n);
  // cache.match answers Range requests itself (206) when the key carries the header.
  const lookup = wantsRange ? new Request(cacheKey, { headers: { Range: request.headers.get("Range")! } }) : cacheKey;
  const hit = await cache.match(lookup);
  if (hit) return hit;
  // Already being fetched (a prefetch from this viewer's previous request, usually): wait for it.
  const pending = inflight.get(cacheKey.url);
  if (pending && (await pending)) {
    const filled = await cache.match(lookup);
    if (filled) return filled;
  }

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

  const { body, length: bodyLength } = await streamPlan(originUrl(origin(env), path), srcStart, range ? clipPlan(plan, range[0], range[1]) : plan);
  headers.set("Content-Length", String(bodyLength));
  if (!range) {
    const [toClient, toCache] = body.tee();
    ctx.waitUntil(cache.put(cacheKey, new Response(toCache, { headers: new Headers(headers) })).catch(() => {}));
    return new Response(toClient, { status, headers });
  }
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

// Files that failed or can't be indexed get the MP4 instead: never worse than the archive.
const hlsServable = (row: FileRow | null) => row?.status !== "unsupported" && row?.status !== "failed" && row?.status !== "gone";

async function serveMp4(request: Request, env: Env, ctx: ExecutionContext, path: string, row: FileRow | null): Promise<Response> {
  const url = originUrl(origin(env), path);
  const meta = await loadMeta(env, path);
  if (meta?.faststart) {
    const res = await serveFaststart(request, env, path, meta, meta.faststart);
    if (res) return res;
    // the origin file changed under the index: serve it as-is and re-index
    ctx.waitUntil(queueRebuild(env, path).catch(() => {}));
  } else if (meta) {
    // indexed before faststart existed (or the file can't have one): rebuild if it's out of date
    if (isStale(env, meta)) ctx.waitUntil(queueRebuild(env, path).catch(() => {}));
  } else if (row?.status === "new") {
    // not indexed yet: index it in the background so the next play gets the faststart MP4
    const claimed = await env.DB.prepare("UPDATE files SET status = 'queued', status_at = ? WHERE path = ? AND status = 'new'").bind(Date.now(), path).run();
    if ((claimed.meta.changes ?? 0) === 1) ctx.waitUntil(env.INDEX_QUEUE.send({ path, reason: "mp4 play" }));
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
    const o = await fetch(originUrl(origin(env), path), { headers: { Range: `bytes=${oStart}-${oEnd}` } });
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
