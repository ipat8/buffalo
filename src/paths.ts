// URL scheme. Buffalo mirrors the origin's paths:
//
//   /vods/public/sep_2025/<name>.mp4                    -> 302 to <name>.m3u8
//   /vods/public/sep_2025/<name>.m3u8                   -> multivariant playlist
//   /vods/public/sep_2025/<name>.hls/index.m3u8         -> media playlist (current version)
//   /vods/public/sep_2025/<name>.hls/<ver>/init.mp4     -> init segment
//   /vods/public/sep_2025/<name>.hls/<ver>/f/<n>.m4s    -> media segment n
//
// <ver> changes whenever the source file changes (or the index format does), so init and
// segment URLs are immutable and safe to cache anywhere. Playlists always revalidate.

import { type Env, origin, prefixes } from "./env.ts";

export type Route =
  | { kind: "mp4"; path: string }
  | { kind: "master"; path: string }
  | { kind: "media"; path: string }
  | { kind: "init"; path: string; ver: string }
  | { kind: "segment"; path: string; ver: string; n: number };

/** `path` is always the decoded origin path of the source .mp4. */
export function route(env: Env, pathname: string): Route | null {
  let decoded: string;
  try {
    decoded = pathname
      .split("/")
      .map((s) => decodeURIComponent(s))
      .join("/");
  } catch {
    return null;
  }
  // No path tricks, encoded or not (same rules remora used): control characters, backslashes,
  // empty segments, "." or ".." segments.
  if (/[\u0000-\u001f\u007f\\]/.test(decoded) || decoded.includes("//")) return null;
  if (decoded.split("/").some((seg) => seg === "." || seg === "..")) return null;
  if (pathname.split("/").some((seg) => /%2f/i.test(seg))) return null; // an encoded "/" inside a name
  if (!prefixes(env).some((p) => decoded.startsWith(p))) return null;

  let m = /^(.+)\.mp4$/i.exec(decoded);
  if (m && !m[1].includes(".hls/")) return { kind: "mp4", path: decoded };
  m = /^(.+)\.m3u8$/.exec(decoded);
  if (m && !m[1].endsWith(".hls/index")) return { kind: "master", path: `${m[1]}.mp4` };
  m = /^(.+)\.hls\/index\.m3u8$/.exec(decoded);
  if (m) return { kind: "media", path: `${m[1]}.mp4` };
  m = /^(.+)\.hls\/([0-9a-f]{12})\/init\.mp4$/.exec(decoded);
  if (m) return { kind: "init", path: `${m[1]}.mp4`, ver: m[2] };
  m = /^(.+)\.hls\/([0-9a-f]{12})\/f\/(\d{1,7})\.m4s$/.exec(decoded);
  if (m) return { kind: "segment", path: `${m[1]}.mp4`, ver: m[2], n: Number(m[3]) };
  return null;
}

const enc = (path: string) => path.split("/").map(encodeURIComponent).join("/");

export const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);
export const baseName = (path: string) => fileName(path).replace(/\.mp4$/i, "");

/** Public URL path of the multivariant playlist for a source file. */
export const masterUrl = (path: string) => enc(path.replace(/\.mp4$/i, ".m3u8"));
/** Relative URI from the master playlist to the media playlist. */
export const mediaRelative = (path: string) => `${encodeURIComponent(baseName(path))}.hls/index.m3u8`;
/**
 * Origin URL of the source file. A path under an EXTRA_ORIGINS prefix is read from that origin
 * with the prefix removed; everything else is read from ORIGIN.
 */
export function originUrl(env: Env, path: string): string {
  for (const [key, base] of Object.entries(env.EXTRA_ORIGINS ?? {})) {
    const prefix = key.replace(/\/*$/, "/");
    if (path.startsWith(prefix)) return base.replace(/\/+$/, "") + enc(path.slice(prefix.length - 1));
  }
  return origin(env) + enc(path);
}

/** R2 key prefix for a source file's index ("v1" is the key-layout version). */
export const keyPrefix = (path: string) => `v1${path.replace(/\.mp4$/i, "")}`;
