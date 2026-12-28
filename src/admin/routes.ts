// Admin panel routes: login, the single-page UI, and a small JSON API.

import type { Env } from "../env.ts";
import * as catalog from "../catalog.ts";
import { crawl, enqueue, schedule } from "../crawl.ts";
import { deleteIndex, indexFile, loadMeta } from "../indexing.ts";
import { masterUrl, originUrl } from "../paths.ts";
import { adminBase, checkPassword, clearCookie, isAuthed, sessionCookie } from "./auth.ts";
import { loginPage, panelPage } from "./page.ts";

const NOSTORE = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" };

const html = (body: string, status = 200, extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "Content-Type": "text/html;charset=UTF-8", ...NOSTORE, ...extra } });
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...NOSTORE } });

/** Returns a response for admin paths, or null if the request isn't for the admin panel. */
export async function handleAdmin(request: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  const base = adminBase(env);
  if (!base) return null;
  const url = new URL(request.url);
  if (url.pathname !== base && !url.pathname.startsWith(base + "/")) return null;
  const sub = url.pathname.slice(base.length) || "/";

  if (sub === "/login" && request.method === "POST") {
    const form = await request.formData();
    if (await checkPassword(env, String(form.get("password") ?? ""))) {
      return new Response(null, { status: 303, headers: { Location: base + "/", "Set-Cookie": await sessionCookie(env, base), ...NOSTORE } });
    }
    return html(loginPage(base, "Wrong password"), 401);
  }
  if (sub === "/logout") return new Response(null, { status: 303, headers: { Location: base + "/", "Set-Cookie": clearCookie(base), ...NOSTORE } });

  if (!(await isAuthed(env, request))) return sub.startsWith("/api/") ? json({ error: "unauthorized" }, 401) : html(loginPage(base));

  if (sub === "/" || sub === "") return html(panelPage(base));
  if (!sub.startsWith("/api/")) return json({ error: "not found" }, 404);
  // CSRF guard: the panel always sends this header; cross-site forms can't
  if (request.method !== "GET" && request.headers.get("X-Buffalo") !== "1") return json({ error: "missing header" }, 403);
  try {
    return await api(sub.slice(4), request, env, ctx, url);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
}

async function api(route: string, request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const db = env.DB;
  switch (route) {
    case "/summary": {
      const seg = Number(env.SEGMENT_SECONDS) || 6;
      const [byStatus, totals, dirs, events, recent, full, stale] = await Promise.all([
        db.prepare("SELECT status, COUNT(*) AS n FROM files GROUP BY status").all<{ status: string; n: number }>(),
        db.prepare("SELECT COUNT(*) AS files, SUM(duration) AS seconds, SUM(index_bytes) AS index_bytes, SUM(segments) AS segments, SUM(plays) AS plays, AVG(index_ms) AS avg_ms FROM files WHERE status = 'ready'").first(),
        db.prepare("SELECT dir, COUNT(*) AS files, SUM(status = 'ready') AS ready FROM files WHERE status != 'gone' GROUP BY dir").all<{ dir: string; files: number; ready: number }>(),
        db.prepare("SELECT at, kind, path, detail FROM events ORDER BY id DESC LIMIT 40").all(),
        catalog.getState(env, "crawl_recent"),
        catalog.getState(env, "crawl_full"),
        db.prepare("SELECT COUNT(*) AS n FROM files WHERE status = 'ready' AND (segment_seconds IS NULL OR segment_seconds != ?)").bind(seg).first<{ n: number }>(),
      ]);
      return json({
        status: Object.fromEntries(byStatus.results.map((r) => [r.status, r.n])),
        totals,
        stale: stale?.n ?? 0,
        dirs: dirs.results,
        events: events.results,
        crawl: { recent, full },
        config: { origin: env.ORIGIN, crawlRoot: env.CRAWL_ROOT, autoIndexDays: Number(env.AUTO_INDEX_DAYS) || 0, segmentSeconds: Number(env.SEGMENT_SECONDS) || 6 },
      });
    }

    case "/files": {
      const where: string[] = [];
      const args: unknown[] = [];
      const status = url.searchParams.get("status");
      const dir = url.searchParams.get("dir");
      const q = url.searchParams.get("q");
      if (status) where.push("status = ?") && args.push(status);
      else where.push("status != 'gone'");
      if (dir) where.push("dir = ?") && args.push(dir);
      if (q) where.push("name LIKE ?") && args.push(`%${q.slice(0, 40)}%`);
      const sorts: Record<string, string> = { name: "name", modified: "modified DESC", plays: "plays DESC", status: "status, modified DESC", size: "size DESC" };
      const order = sorts[url.searchParams.get("sort") ?? ""] ?? "modified DESC";
      const limit = Math.min(Number(url.searchParams.get("limit")) || 100, 500);
      const offset = Number(url.searchParams.get("offset")) || 0;
      const sql = `FROM files ${where.length ? "WHERE " + where.join(" AND ") : ""}`;
      const [rows, count] = await Promise.all([
        db.prepare(`SELECT * ${sql} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(...args, limit, offset).all(),
        db.prepare(`SELECT COUNT(*) AS n ${sql}`).bind(...args).first<{ n: number }>(),
      ]);
      return json({ total: count?.n ?? 0, rows: rows.results });
    }

    case "/file": {
      const path = url.searchParams.get("path") ?? "";
      const [row, meta] = await Promise.all([catalog.getFile(env, path), loadMeta(env, path, true)]);
      if (!row) return json({ error: "unknown file" }, 404);
      const events = await db.prepare("SELECT at, kind, detail FROM events WHERE path = ? ORDER BY id DESC LIMIT 20").bind(path).all();
      return json({ row, meta, events: events.results, playlist: masterUrl(path), origin: originUrl(env, path) });
    }

    case "/action": {
      if (request.method !== "POST") return json({ error: "POST only" }, 405);
      const body = (await request.json()) as { action: string; paths?: string[]; dir?: string };
      const paths = (body.paths ?? []).slice(0, 1000);
      switch (body.action) {
        case "index-now": {
          // runs here and now (one file), so the result comes back in the response
          if (paths.length !== 1) return json({ error: "index-now takes exactly one path" }, 400);
          const out = await indexFile(env, paths[0], "admin");
          return json(out.ok ? { ok: true, ms: out.ms, segments: out.meta.segments } : "locked" in out ? { ok: false, error: "already being indexed" } : out);
        }
        case "queue":
          return json({ queued: await enqueue(env, paths, "admin") });
        case "reindex": {
          for (const p of paths) await deleteIndex(env, p);
          await catalog.event(env, "reindex", paths.length === 1 ? paths[0] : null, `${paths.length} file(s) cleared and queued`);
          return json({ queued: await enqueue(env, paths, "admin reindex") });
        }
        case "delete": {
          for (const p of paths) await deleteIndex(env, p);
          await catalog.event(env, "deleted", paths.length === 1 ? paths[0] : null, `${paths.length} index(es) deleted`);
          return json({ deleted: paths.length });
        }
        case "queue-dir": {
          const r = await db.prepare("SELECT path FROM files WHERE dir = ? AND status IN ('new','failed')").bind(body.dir ?? "").all<{ path: string }>();
          return json({ queued: await enqueue(env, r.results.map((x) => x.path), "admin folder") });
        }
        case "queue-all": {
          const r = await db.prepare("SELECT path FROM files WHERE status = 'new'").all<{ path: string }>();
          return json({ queued: await enqueue(env, r.results.map((x) => x.path), "admin all") });
        }
        case "retry-failed": {
          const r = await db.prepare("SELECT path FROM files WHERE status = 'failed'").all<{ path: string }>();
          await db.prepare("UPDATE files SET attempts = 0 WHERE status = 'failed'").run();
          return json({ queued: await enqueue(env, r.results.map((x) => x.path), "admin retry") });
        }
        case "retry-unsupported": {
          // e.g. after an indexer upgrade widens what can be indexed
          const r = await db.prepare("SELECT path FROM files WHERE status = 'unsupported'").all<{ path: string }>();
          await db.prepare("UPDATE files SET attempts = 0, error = NULL WHERE status = 'unsupported'").run();
          return json({ queued: await enqueue(env, r.results.map((x) => x.path), "admin retry unsupported") });
        }
        case "crawl-recent":
        case "crawl-full": {
          const res = await crawl(env, body.action === "crawl-full" ? "full" : "recent");
          const sched = await schedule(env);
          return json({ ...res, ...sched });
        }
        case "clear-events":
          await db.prepare("DELETE FROM events").run();
          return json({ ok: true });
        default:
          return json({ error: `unknown action ${body.action}` }, 400);
      }
    }
  }
  return json({ error: "not found" }, 404);
}
