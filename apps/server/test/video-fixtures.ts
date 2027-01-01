/** Small synthetic movies made by ffmpeg, and a way to look at the pixels of a JPEG. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ffmpegPath } from "../src/comms/ffmpeg";

const ff = (args: string[]): Buffer => execFileSync(ffmpegPath()!, ["-nostdin", "-hide_banner", "-loglevel", "error", ...args], { stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });

/**
 * A one-second movie: red over blue for the first half, then green. `rotate` only marks it (a display matrix,
 * as a phone does), turning it counter-clockwise on show: the red half is then on the LEFT.
 */
export function movieFixture(o: { w: number; h: number; rotate?: number; webm?: boolean }): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "movie-"));
  try {
    const out = join(dir, o.webm ? "a.webm" : "a.mp4");
    const size = `s=${o.w}x${o.h}:r=10:d=0.5`;
    const graph = `color=red:${size},drawbox=x=0:y=${o.h / 2}:w=${o.w}:h=${o.h / 2}:color=blue:t=fill[a];color=lime:${size}[b];[a][b]concat=n=2:v=1,format=yuv420p[v]`;
    ff(["-filter_complex", graph, "-map", "[v]", "-c:v", o.webm ? "libvpx-vp9" : "mpeg4", ...(o.webm ? ["-b:v", "500k"] : ["-q:v", "2"]), "-y", out]);
    if (!o.rotate) return readFileSync(out);
    const turned = join(dir, "b.mp4");
    ff(["-display_rotation", String(o.rotate), "-i", out, "-c", "copy", "-y", turned]);
    return readFileSync(turned);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Width and height from a JPEG's frame header, and the colour at a relative position. */
export function jpegPixels(jpeg: Buffer): { w: number; h: number; at(x: number, y: number): [number, number, number] } {
  assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff], "a JPEG");
  let off = 2;
  while (!(jpeg[off + 1]! >= 0xc0 && jpeg[off + 1]! <= 0xc2)) off += 2 + jpeg.readUInt16BE(off + 2);
  const h = jpeg.readUInt16BE(off + 5), w = jpeg.readUInt16BE(off + 7);
  const dir = mkdtempSync(join(tmpdir(), "jpeg-"));
  try {
    const file = join(dir, "p.jpg");
    writeFileSync(file, jpeg);
    const rgb = ff(["-i", file, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
    assert.equal(rgb.length, w * h * 3);
    return { w, h, at: (x, y) => { const i = (Math.floor(y * h) * w + Math.floor(x * w)) * 3; return [rgb[i]!, rgb[i + 1]!, rgb[i + 2]!]; } };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The same colour, give or take what lossy coding does. */
export function near(got: [number, number, number], want: [number, number, number]): void {
  assert.ok(got.every((v, i) => Math.abs(v - want[i]!) <= 40), `${got} is not near ${want}`);
}
