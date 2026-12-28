# 🦬 buffalo

Virtual HLS for the PaymoneyWubby VOD archive, on Cloudflare Workers.

The archive's MP4s are progressive files with the `moov` at the end, up to 39 GB and 12 hours
long. iOS struggles with them: the player has to download a 30–52 MB `moov` before the first frame.
buffalo serves every file as HLS instead, **without copying or transcoding anything**:

- A one-time **index** per file (about 0.2% of the file's size) is stored in R2.
- Each HLS segment is a few KB of generated headers followed by the origin's own bytes, streamed
  straight through from one Range request.
- Playback starts after a small playlist plus one ~5 MB segment, and a seek fetches only the
  segment it lands in.

On an iPhone (iOS 18.7), against remora's virtual-faststart MP4 for the same 7.3 h file:

| | first frame | mid-file seek |
|---|---|---|
| buffalo / vHLS | ~2 s cold (0.2 s warm) | 2.0 s |
| remora (faststart MP4) | 8.6 s | 2.8 s |
| original MP4 | 11.6 s | never resumed |

## URLs

buffalo mirrors the origin's paths (`ORIGIN` + `PATH_PREFIXES` in `wrangler.toml`):

| request | response |
|---|---|
| `/vods/public/sep_2025/<name>.mp4` | HLS-capable clients: `302` → `<name>.m3u8`. Everyone else: the MP4, as a faststart file once indexed (see below) |
| `/vods/public/sep_2025/<name>.m3u8` | multivariant playlist; **indexes the file on first play** |
| `…/<name>.hls/index.m3u8` | media playlist |
| `…/<name>.hls/<ver>/init.mp4` | init segment (immutable) |
| `…/<name>.hls/<ver>/f/<n>.m4s` | media segment *n* (immutable) |
| `/robots.txt` | `Disallow: /` |
| anything else | `404` |

### One `.mp4` URL for every client

A player can keep pointing at the `.mp4` URL (`<hls-video src="….mp4">` in media-chrome). buffalo
decides per request, from `User-Agent` and `Sec-Fetch-Dest` (responses carry `Vary` on both):

| Requester | Gets |
|---|---|
| hls.js (`Sec-Fetch-Dest: empty`) in any browser | `302` → HLS |
| Apple's media stack (`AppleCoreMedia`: iPhone, iPad, Mac, AirPlay) | `302` → HLS |
| `<video>` in Safari, any iOS browser, Android Chrome, Chrome/Edge 142+ | `302` → HLS |
| `<video>` in Firefox or older Chrome, Chromecast (`CrKey`), tabs/downloads, VLC, curl | the MP4 |
| anything, with `?raw` | the MP4 |

The MP4 is a **virtual faststart** file once the file is indexed: `head.bin` (ftyp + the moov
with its chunk offsets shifted) from R2, then the origin's mdat by Range. Same size, seekable,
downloadable; responses carry `X-Buffalo: faststart`. Before indexing (the first MP4 play
queues it), or if the origin file no longer matches the index, the origin file is passed
through untouched. Files that failed or can't be indexed get the MP4, never HLS. A play of a file
that failed fewer than 3 times (or not within the last hour) queues a retry in the background, so
the next play gets HLS once it succeeds.


- **CORS** is the same as remora's: `*`, with `Range` allowed and `Content-Range`/`ETag` exposed.
- **`<ver>`** is derived from the source's ETag and size, so a replaced source file gets new segment
  URLs. Segments and init are cached as `immutable` everywhere, while playlists always revalidate.

In a player, swap the host and extension:

```html
<hls-video src="https://buffalo.ipat8.com/vods/public/dec_2026/14_no-title_1797241213_000.m3u8"></hls-video>
```

## How it works

```
viewer ──► buffalo.ipat8.com (Worker)
             │  .m3u8 ─ R2 meta ─(missing)─► index now (D1 lock) ─► R2
             │  .m4s  ─ Cache API ─(miss)─► R2 record (16 KB) + origin Range ─► stream
             ▼
        archive.wubby.tv (origin, untouched)

cron */5 ─► crawl newest folders ─► D1 catalog ─► Queue ─► index (≤3 at a time)
cron daily ─► full crawl (marks removed files gone, prunes old events)
```

- **Indexer** (`src/vhls/indexer.ts`):
  - Loads the `moov` once and walks the sample tables with cursors, so memory stays flat at about
    70 MB peak for the largest files, within the Worker's 128 MB.
  - Writes `segments.bin` to R2 as a stream, in two passes: the first measures it, the second writes it.
  - A 12-hour file takes about 0.5 s of CPU. Wall time is mostly downloading the `moov`.
  - With `SEGMENT_SECONDS=6` and the cut tolerance set to 1.0, its output is byte-identical to the
    reference prototype's (`npm run test:parity`). Served packets match the source exactly.
- **Segments** (`src/vhls/boxes.ts`) use one `moof`+`mdat` per contiguous run of samples, the CMAF
  chunk shape. That's the layout iOS accepts; Apple's decoder rejects multiple `trun` boxes per `traf`.
- **Edit lists:** a leading empty edit (common in the 2023–24 files) becomes a decode-time shift,
  and a single media edit (B-frame delay, AAC priming) is carried into the init segment. Output
  packet timestamps match the source exactly.
- **Files that can't be indexed** (3 in the archive are already fragmented) are marked
  `unsupported`, and their `.mp4` URLs pass through unchanged.

| binding | what it holds |
|---|---|
| `INDEX` (R2 `buffalo-index`) | `v1/<path>/meta.json` and `v1/<path>/<ver>/{meta.json, segments.bin, segtab.bin, init.mp4, index.m3u8, head.bin}` |
| `DB` (D1 `buffalo`) | catalog of files + status, retired index versions, crawl state, activity log |
| `INDEX_QUEUE` (Queue `buffalo-index`) | one message per file to index |

## Setup and deploy

No Terraform needed. Wrangler creates everything.

```sh
npm install
npx wrangler login
./scripts/setup.sh        # R2 bucket, Queue, D1 (+ id into wrangler.toml), migrations, admin secrets
npx wrangler deploy       # also creates the buffalo.ipat8.com custom domain + DNS record
./scripts/smoke.sh        # end-to-end check against production
```

- **What `setup.sh` prints:** the generated admin path. Keep it; the panel is reachable only there.
- **Location:** `setup.sh` puts D1 and R2 in eastern North America (`LOCATION=enam`). Override with
  `LOCATION=... ./scripts/setup.sh`.
- **Custom domain:** `buffalo.ipat8.com` is configured as a Workers custom domain, so the `ipat8.com`
  zone must be on the same Cloudflare account. `workers_dev` is off.

## Admin panel

The panel lives at `https://buffalo.ipat8.com<ADMIN_PATH>`. Both `ADMIN_PATH` and `ADMIN_PASSWORD`
are Worker secrets. Any other path gets the same `404` as any unknown URL, so the panel can't be
discovered by probing.

**What it shows:**
- Totals by status, hours indexed, index storage, playlist loads and the last crawl times.
- A file table with filters by status, folder and name.
- Activity for each file, plus a media-chrome player for anything that's ready.

**Actions:**
- **Index now** runs immediately and shows the result.
- **Queue**, **Re-index** and **Delete index** work on single files or a selection.
- **Crawl recent**, **Full crawl**, **Queue all new** and **Retry failed** apply to the whole archive.

**Security:**
- Sessions are an HMAC-signed `HttpOnly; Secure; SameSite=Strict` cookie scoped to the admin path,
  valid for 7 days. Changing `ADMIN_PASSWORD` signs everyone out.
- A wrong password costs 750 ms.
- API writes require an `X-Buffalo` header, as a CSRF guard.

## Configuration (`[vars]` in `wrangler.toml`)

| var | default | meaning |
|---|---|---|
| `ORIGIN` | `https://archive.wubby.tv` | where source files live |
| `EXTRA_ORIGINS` | unset | more places to read files from, as `{ "/vods/public/r2/" = "https://videos.example.com" }`. `/vods/public/r2/a.mp4` is then read from `https://videos.example.com/a.mp4`. Prefixes must sit under `PATH_PREFIXES`. The crons don't crawl these, so files index on first play. |
| `PATH_PREFIXES` | `/vods/public/` | only these paths are served or indexed |
| `CRAWL_ROOT` | `/vods/public/` | listing the crons crawl |
| `AUTO_INDEX_DAYS` | `30` | the cron auto-indexes files listed within this many days. Older files index on first play, or via **Queue all new** in the admin panel. `0` disables auto-indexing. |
| `SEGMENT_SECONDS` | `2` | target segment length. A segment is cut at the first keyframe ≥ 80% of the target, so `2` gives one GOP (~1.9 s) per segment, which keeps seeks cheap. |

### Changing the segment length

Changing `SEGMENT_SECONDS` (or an index-format change) makes existing indexes **stale**. They're
rebuilt gradually, with no downtime:

- **While a file waits,** stale indexes keep serving. A playlist request for a stale file also queues
  its rebuild.
- **The 5-minute cron** rebuilds 30 stale files per run, most recently played first. The admin panel
  shows how many are left.
- **The segment length is part of `<ver>`**, so rebuilt segments get new immutable URLs.
- **Replaced versions stay servable for 24 hours** (`retired_versions` in D1) for viewers still on
  the old playlist. After that, the cron deletes their R2 objects.

At 2 s instead of 6 s, the index grows only ~2% (it's dominated by per-sample data). Playlists
triple in length, though: a 12 h one is ~0.9 MB raw. Cloudflare doesn't compress the HLS content
type by default, so the Worker compresses playlists itself; a 12 h playlist is ~3 KB with Brotli.

### Backfilling the whole archive

The archive is 1,366 files, 13.4 TB and about 4,100 hours. A full backfill:
- **Stores about 25 GB of index.**
- **Reads about 23 GB of `moov`s from the origin**, once.

The queue runs 3 files at a time, so it finishes in roughly an hour. Click **Queue all new** in the
admin panel to start it.

## Costs (rough, Workers Paid)

- **R2 storage:** the full archive's index is about 25 GB, which is about **$0.22/month** after the
  10 GB free tier. Each segment cache miss is one Class B read ($0.36 per million).
- **D1, Queues, cron:** small tables, about 1,400 queue messages for a backfill, and 288 cron runs a
  day of a few requests each. All within the included allowances.
- **Workers:** one request per segment (about 600 per viewer-hour). CPU per request is small, because
  media bytes are piped, not processed.

## Development

```sh
printf 'ADMIN_PATH=/_ops-dev12345\nADMIN_PASSWORD=dev\n' > .dev.vars
npm run db:migrate:local
npx wrangler dev --test-scheduled --var AUTO_INDEX_DAYS:0
curl 'http://localhost:8787/__scheduled?cron=*/5+*+*+*+*'      # run the 5-minute cron
./scripts/smoke.sh http://localhost:8787
npm run typecheck
npm run test:parity -- <file-or-url> [reference-index-dir]
```

`wrangler dev` uses local D1, R2 and Queue simulations and fetches from the real origin.
