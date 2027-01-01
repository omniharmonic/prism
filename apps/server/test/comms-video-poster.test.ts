/**
 * Video previews (comms/video-poster.ts): a THUMBNAIL token whose source is a movie answers a JPEG
 * of its first frame, upright and no larger than asked. Synthetic movies made by ffmpeg, a fake
 * homeserver; the BlueBubbles half is in bluebubbles.test.ts.
 */
process.env.SECRETS_KEY ??= Buffer.alloc(32, 7).toString("base64");
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { resolveVaultEntry } from "../src/db";
import { putSecret } from "../src/secrets";
import { mintMediaToken, setCommsMediaFetcherForTests } from "../src/comms/media";
import { ffmpegPath, setFfmpegPathForTests } from "../src/comms/ffmpeg";
import { _resetPostersForTests, posterPathFor, posterStats, setPosterLimitsForTests, setPosterClockForTests } from "../src/comms/video-poster";
import { resetDb, makeSession, sessionCookie } from "./helpers";
import { jpegPixels, movieFixture, near } from "./video-fixtures";

const needs = { skip: !ffmpegPath() && "ffmpeg not installed" };
const THUMB = { w: 512, h: 512 };
type Call = { mxc: string; thumb: boolean; range?: string };
let calls: Call[] = [];
/** What the fake homeserver holds: the original, and the status its /thumbnail answers. */
let media: { bytes: Buffer; type: string; thumbStatus: number; thumbBytes?: Buffer; downloadStatus?: number; ranges?: boolean; declaredLength?: number };
/** Full downloads of `slow…` media wait for this. */
let gate: Promise<void> = Promise.resolve();
const prev = process.env.COMMS_ENABLED;

function homeserver(mxc: string, opts: { thumb?: unknown; range?: string }): Response {
  calls.push({ mxc, thumb: !!opts.thumb, ...(opts.range ? { range: opts.range } : {}) });
  if (opts.thumb) {
    if (media.thumbStatus !== 200) return Response.json({ errcode: "M_UNKNOWN" }, { status: media.thumbStatus });
    return new Response(new Uint8Array(media.thumbBytes!), { status: 200, headers: { "content-type": media.type, "content-length": String(media.thumbBytes!.length) } });
  }
  if (media.downloadStatus) return Response.json({ errcode: "M_NOT_FOUND" }, { status: media.downloadStatus });
  const m = media.ranges === false ? null : /^bytes=0-(\d+)$/.exec(opts.range ?? "");
  if (m) {
    const part = media.bytes.subarray(0, Number(m[1]) + 1);
    return new Response(new Uint8Array(part), { status: 206, headers: { "content-type": media.type, "content-range": `bytes 0-${part.length - 1}/${media.bytes.length}`, "content-length": String(part.length) } });
  }
  return new Response(new Uint8Array(media.bytes), { status: 200, headers: { "content-type": media.type, "content-length": String(media.declaredLength ?? media.bytes.length) } });
}

beforeEach(async () => {
  resetDb();
  process.env.COMMS_ENABLED = "true";
  putSecret(resolveVaultEntry(undefined).id, config.ownerEmail, "matrix", JSON.stringify({ homeserver: "https://matrix.example.test", accessToken: "syt_secret" }));
  calls = [];
  await _resetPostersForTests();
  setCommsMediaFetcherForTests(() => ({ downloadMedia: async (mxc: string, opts: { thumb?: unknown; range?: string } = {}) => {
    const res = homeserver(mxc, opts);
    if (mxc.includes("/slow") && !opts.thumb && !opts.range) await gate;
    return res;
  } }));
});
afterEach(async () => {
  setCommsMediaFetcherForTests(null);
  setFfmpegPathForTests(undefined);
  setPosterLimitsForTests(null);
  setPosterClockForTests(null);
  await _resetPostersForTests();
  if (prev === undefined) delete process.env.COMMS_ENABLED; else process.env.COMMS_ENABLED = prev;
});

const get = (id: string, opts: { thumb?: { w: number; h: number } | null; headers?: Record<string, string> } = {}) => {
  const thumb = opts.thumb === undefined ? THUMB : opts.thumb;
  const token = mintMediaToken(`mxc://example.test/${id}`, { email: config.ownerEmail }, thumb ? { thumb } : {});
  return createApp().request(`/api/comms/media/${token}`, { headers: { cookie: sessionCookie(makeSession(config.ownerEmail)), ...opts.headers } });
};
const downloads = () => calls.filter((c) => !c.thumb && !c.range).length;
const probes = () => calls.filter((c) => !c.thumb && c.range).length;
const leftovers = (): string[] => {
  const dir = dirname(posterPathFor("x", THUMB));
  return existsSync(dir) ? readdirSync(dir).filter((f) => !f.endsWith(".jpg")) : [];
};
/** An executable standing in for ffmpeg. */
function fakeFfmpeg(script: string): string {
  const p = join(mkdtempSync(join(tmpdir(), "fake-ffmpeg-")), "ffmpeg");
  writeFileSync(p, `#!/bin/sh\n${script}\n`);
  chmodSync(p, 0o755);
  return p;
}

test("a Matrix movie's thumbnail token answers its first frame as a JPEG, hardened and cached", needs, async () => {
  for (const thumbStatus of [404, 400]) {
    calls = [];
    media = { bytes: movieFixture({ w: 1280, h: 720 }), type: "video/mp4", thumbStatus };
    const r = await get(`movie${thumbStatus}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "image/jpeg");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.match(r.headers.get("cache-control") ?? "", /^private, max-age=\d+$/);
    assert.equal(r.headers.get("content-disposition"), null);
    const jpeg = Buffer.from(await r.arrayBuffer());
    assert.equal(r.headers.get("content-length"), String(jpeg.length));
    const px = jpegPixels(jpeg);
    assert.deepEqual([px.w, px.h], [512, 288], "fitted inside 512×512");
    // The first frame is red over blue; the movie turns green later.
    near(px.at(0.5, 0.2), [255, 0, 0]);
    near(px.at(0.5, 0.8), [0, 0, 255]);
    assert.deepEqual(calls.map((c) => [c.thumb, !!c.range]), [[true, false], [false, true], [false, false]], "thumbnail, a small probe, one download");

    // Cached on disk, privately: nothing upstream, no second run.
    const runs = posterStats.runs;
    const again = await get(`movie${thumbStatus}`);
    assert.deepEqual(Buffer.from(await again.arrayBuffer()), jpeg);
    assert.equal(calls.length, 3);
    assert.equal(posterStats.runs, runs);
    const file = posterPathFor(`mxc://example.test/movie${thumbStatus}`, THUMB);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
    assert.match(file, /\/[0-9a-f]{64}\.jpg$/, "no media id on disk");
    assert.deepEqual(leftovers(), []);
  }
});

test("a rotated phone movie comes out upright; a small one is not enlarged", needs, async () => {
  media = { bytes: movieFixture({ w: 320, h: 180, rotate: 90 }), type: "video/mp4", thumbStatus: 404 };
  const px = jpegPixels(Buffer.from(await (await get("rotated")).arrayBuffer()));
  assert.deepEqual([px.w, px.h], [180, 320]);
  near(px.at(0.2, 0.5), [255, 0, 0]);
  near(px.at(0.8, 0.5), [0, 0, 255]);
  // A smaller thumbnail of the same movie is its own rendition.
  const small = jpegPixels(Buffer.from(await (await get("rotated", { thumb: { w: 128, h: 128 } })).arrayBuffer()));
  assert.deepEqual([small.w, small.h], [72, 128]);
});

test("an animated webm sticker gets a picture too, and a homeserver that ignores ranges still works", needs, async (t) => {
  let bytes: Buffer;
  try { bytes = movieFixture({ w: 256, h: 256, webm: true }); } catch { return t.skip("no VP8/VP9 encoder in this ffmpeg"); }
  media = { bytes, type: "video/webm", thumbStatus: 400, ranges: false };
  const r = await get("sticker");
  assert.equal(r.status, 200);
  const px = jpegPixels(Buffer.from(await r.arrayBuffer()));
  assert.deepEqual([px.w, px.h], [256, 256]);
  near(px.at(0.5, 0.2), [255, 0, 0]);
});

test("parallel requests share one probe, one download and one ffmpeg run", needs, async () => {
  media = { bytes: movieFixture({ w: 320, h: 180 }), type: "video/mp4", thumbStatus: 404 };
  const runs = posterStats.runs;
  const all = await Promise.all(Array.from({ length: 6 }, () => get("same")));
  for (const r of all) {
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "image/jpeg");
    assert.ok((await r.arrayBuffer()).byteLength > 100);
  }
  assert.equal(posterStats.runs, runs + 1);
  assert.equal(downloads(), 1);
  assert.equal(probes(), 1);
});

test("image thumbnails are untouched; a dead image answers as before for at most one small extra request", async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(9000, 1)]);
  media = { bytes: png, type: "image/png", thumbStatus: 200, thumbBytes: png };
  const ok = await get("photo");
  assert.equal(ok.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), png);
  assert.equal(calls.length, 1, "a thumbnail the homeserver has: one request, as before");

  setFfmpegPathForTests(fakeFfmpeg("exit 1"));
  for (const [thumbStatus, downloadStatus, status, error] of [[404, 404, 404, "media_unavailable"], [400, 404, 502, "media_upstream"], [404, undefined, 404, "media_unavailable"], [400, 502, 502, "media_upstream"]] as const) {
    const id = `dead${thumbStatus}-${downloadStatus ?? "there"}`;
    calls = [];
    media = { bytes: png, type: "image/png", thumbStatus, ...(downloadStatus ? { downloadStatus } : {}) };
    for (let i = 0; i < 2; i++) {
      const r = await get(id);
      assert.equal(r.status, status, id);
      assert.deepEqual(await r.json(), { error }, id);
    }
    assert.equal(probes(), 1, `${id}: one probe, then remembered`);
    assert.equal(downloads(), 0, id);
  }
  // Any other failure is not looked into at all.
  calls = [];
  media = { bytes: png, type: "image/png", thumbStatus: 500 };
  assert.equal((await get("broken-server")).status, 502);
  assert.equal(calls.length, 1);
});

test("a dead image never waits behind movies being fetched", needs, async () => {
  let release!: () => void;
  gate = new Promise((r) => { release = r; });
  const movie = movieFixture({ w: 320, h: 180 });
  media = { bytes: movie, type: "video/mp4", thumbStatus: 404 };
  const movies = ["slow1", "slow2", "slow3"].map((id) => get(id));
  // All three must be known as movies before the fake homeserver turns into a dead image.
  while (probes() < 3 || downloads() < 2) await new Promise((r) => setImmediate(r));
  media = { bytes: movie, type: "image/png", thumbStatus: 404, downloadStatus: 404 };
  const dead = await get("dead-avatar");
  assert.equal(dead.status, 404);
  assert.deepEqual(await dead.json(), { error: "media_unavailable" });
  assert.equal(downloads(), 2, "two movies at a time; the third waits");
  media = { bytes: movie, type: "video/mp4", thumbStatus: 404 };
  release();
  for (const r of await Promise.all(movies)) assert.equal(r.headers.get("content-type"), "image/jpeg");
});

test("a homeserver that answers the movie itself as its thumbnail: a picture all the same, never the movie", needs, async () => {
  const movie = movieFixture({ w: 320, h: 180 });
  media = { bytes: movie, type: "video/mp4", thumbStatus: 200, thumbBytes: movie };
  const r = await get("echo");
  assert.equal(r.headers.get("content-type"), "image/jpeg");
  setFfmpegPathForTests(null);
  assert.equal((await get("echo2")).status, 404);
});

test("a movie no picture can be made from: 404 (the app's \"no picture\"), remembered, then tried again", needs, async () => {
  let now = 1_000_000;
  setPosterClockForTests(() => now);
  const broken = Buffer.concat([movieFixture({ w: 320, h: 180 }).subarray(0, 64), Buffer.alloc(5000, 9)]);
  media = { bytes: broken, type: "video/mp4", thumbStatus: 404 };
  for (let i = 0; i < 3; i++) {
    const r = await get("broken");
    assert.equal(r.status, 404);
    assert.deepEqual(await r.json(), { error: "media_unavailable" });
  }
  assert.equal(downloads(), 1, "a scroll does not download it again");
  assert.deepEqual(leftovers(), []);
  now += 24 * 3_600_000;
  assert.equal((await get("broken")).status, 404);
  assert.equal(downloads(), 2);
});

test("too large, too slow or no ffmpeg: a clean refusal, never the movie", needs, async () => {
  const movie = movieFixture({ w: 320, h: 180 });
  media = { bytes: movie, type: "video/mp4", thumbStatus: 404 };
  const runs = posterStats.runs;
  setPosterLimitsForTests({ maxInputBytes: 1000 });
  // Streamed past the cap (the declared length lies), and refused up front by the declared length.
  media.declaredLength = 10;
  assert.equal((await get("big1")).status, 404);
  delete media.declaredLength;
  assert.equal((await get("big2")).status, 404);
  assert.equal(posterStats.runs, runs, "ffmpeg never saw them");
  setPosterLimitsForTests({ timeoutMs: 50 });
  setFfmpegPathForTests(fakeFfmpeg("exec sleep 30"));
  const slow = await get("slow");
  assert.equal(slow.status, 404);
  assert.deepEqual(await slow.json(), { error: "media_unavailable" });
  assert.deepEqual(leftovers(), []);
  // Without ffmpeg there is nothing to gain from asking further: today's answer, no extra request.
  setFfmpegPathForTests(null);
  calls = [];
  assert.equal((await get("none")).status, 404);
  assert.equal(calls.length, 1);
  // Installed later: nothing was held against the movie.
  setFfmpegPathForTests(undefined);
  setPosterLimitsForTests(null);
  assert.equal((await get("none")).status, 200);
});

test("the full-size token still streams the movie, ranges included", needs, async () => {
  const movie = movieFixture({ w: 320, h: 180 });
  media = { bytes: movie, type: "video/mp4", thumbStatus: 404 };
  const r = await get("full", { thumb: null });
  assert.equal(r.headers.get("content-type"), "video/mp4");
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), movie);
  const part = await get("full", { thumb: null, headers: { range: "bytes=0-9" } });
  assert.equal(part.status, 206);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), movie.subarray(0, 10));
  assert.deepEqual(calls.map((c) => c.range), [undefined, "bytes=0-9"]);
});
