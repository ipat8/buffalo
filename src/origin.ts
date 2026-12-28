// Reading the origin: probing a file, a memory-frugal RangeSource for the indexer, and
// streaming a segment plan straight through from one Range request.

import { HttpError } from "./http.ts";
import { type Part, planLength } from "./vhls/boxes.ts";
import type { RangeSource } from "./vhls/indexer.ts";

export interface Probe {
  size: number;
  etag: string | null;
  lastModified: string | null;
}

/** Size and validators of an origin file, or null if it does not exist. */
export async function probe(url: string): Promise<Probe | null> {
  const res = await fetch(url, { headers: { Range: "bytes=0-0" } });
  res.body?.cancel();
  if (res.status === 404 || res.status === 410) return null;
  const cr = res.headers.get("content-range");
  if (res.status !== 206 || !cr) throw new HttpError(502, `origin answered ${res.status} to a Range probe`);
  return { size: Number(cr.split("/")[1]), etag: res.headers.get("etag"), lastModified: res.headers.get("last-modified") };
}

async function openRange(url: string, start: number, end: number, ifMatch?: string | null): Promise<ReadableStream<Uint8Array>> {
  const headers: Record<string, string> = { Range: `bytes=${start}-${end}` };
  if (ifMatch) headers["If-Match"] = ifMatch;
  const res = await fetch(url, { headers });
  const len = res.headers.get("content-length");
  if (res.status !== 206 || !res.body || (len !== null && Number(len) !== end - start + 1)) {
    res.body?.cancel();
    throw new HttpError(502, `origin answered ${res.status} (length ${len}) to Range ${start}-${end}`);
  }
  return res.body;
}

/** RangeSource that fills one preallocated buffer per read (no arrayBuffer() double copy). */
export function rangeSource(url: string, p: Probe): RangeSource {
  return {
    size: p.size,
    async read(offset, length) {
      const out = new Uint8Array(length);
      const reader = (await openRange(url, offset, offset + length - 1)).getReader();
      let at = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (at + value.length > length) throw new HttpError(502, "origin sent more bytes than requested");
        out.set(value, at);
        at += value.length;
      }
      if (at !== length) throw new HttpError(502, `origin sent ${at} of ${length} bytes`);
      return out;
    },
  };
}

const BLOCK = 256 * 1024;

/**
 * Streams a plan: generated header bytes interleaved with origin bytes, forwarded in BLOCK-sized
 * writes (bytes the plan doesn't reference are skipped). The origin request is made
 * and checked before returning, so origin failures surface as a 502 rather than a truncated body.
 */
export async function streamPlan(url: string, srcStart: number, plan: Part[]): Promise<{ body: ReadableStream<Uint8Array>; length: number }> {
  const srcParts = plan.filter((p): p is { src: [number, number] } => "src" in p);
  const spanStart = srcParts.length ? srcParts[0].src[0] : 0;
  const spanEnd = srcParts.length ? srcParts[srcParts.length - 1].src[1] : 0;
  const origin = srcParts.length ? await openRange(url, srcStart + spanStart, srcStart + spanEnd - 1) : null;
  const length = planLength(plan);
  const { readable, writable } = new FixedLengthStream(length);

  (async () => {
    const w = writable.getWriter();
    const reader = origin?.getReader({ mode: "byob" });
    let pos = spanStart;
    let left: Uint8Array | null = null;
    // A segment is over a thousand tiny parts. Every stream read or write costs CPU, so move big blocks.
    let block = new Uint8Array(BLOCK);
    let used = 0;
    const flush = async () => {
      if (!used) return;
      await w.write(block.subarray(0, used));
      block = new Uint8Array(BLOCK);
      used = 0;
    };
    const write = async (bytes: Uint8Array) => {
      for (let i = 0; i < bytes.length; ) {
        const part = bytes.subarray(i, i + BLOCK - used);
        block.set(part, used);
        used += part.length;
        i += part.length;
        if (used === BLOCK) await flush();
      }
    };
    const pull = async (n: number, emit: boolean) => {
      while (n > 0) {
        if (!left || !left.length) {
          const r = await reader!.readAtLeast(BLOCK, new Uint8Array(BLOCK));
          if (!r.value?.length) throw new Error(`origin ended early at ${pos}`);
          left = r.value;
        }
        const take = Math.min(n, left.length);
        if (emit) await write(left.subarray(0, take));
        left = left.subarray(take);
        pos += take;
        n -= take;
      }
    };
    try {
      for (const p of plan) {
        if ("bytes" in p) await write(p.bytes);
        else {
          await pull(p.src[0] - pos, false);
          await pull(p.src[1] - p.src[0], true);
        }
      }
      await flush();
      await reader?.cancel();
      await w.close();
    } catch (e) {
      await reader?.cancel().catch(() => {});
      await w.abort(e).catch(() => {});
    }
  })();
  return { body: readable, length };
}

/** Plain CORS passthrough of an origin file (used for files that can't be indexed). */
export async function passthrough(request: Request, url: string): Promise<Response> {
  const headers = new Headers();
  for (const h of ["range", "if-range", "if-none-match", "if-modified-since"]) {
    const v = request.headers.get(h);
    if (v) headers.set(h, v);
  }
  const res = await fetch(url, { method: request.method === "HEAD" ? "HEAD" : "GET", headers });
  const out = new Response(res.body, res);
  out.headers.delete("Set-Cookie");
  return out;
}
