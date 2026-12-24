import type Kawarp from "@kawarp/core";
import { measureHighlightLuminance } from "./artworkBrightness";

// Isolated content scripts can exchange string details in both Chromium and Firefox.
// Only send the three swatches and a brightness value. Never expose pixels or a URL.
const REQUEST = "blyrics:video-palette:v1";
const RESPONSE = "blyrics:video-colors:v1";

type Bucket = { r: number; g: number; b: number; count: number };

// Keep the same 5-bit buckets and accent selection as Better Lyrics mediaColors.ts.
function swatches(pixels: Uint8ClampedArray) {
  const bins = new Map<number, Bucket>();
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    const r = pixels[i],
      g = pixels[i + 1],
      b = pixels[i + 2];
    const key = (r >> 5) * 64 + (g >> 5) * 8 + (b >> 5);
    let bin = bins.get(key);
    if (!bin) {
      bin = { r: 0, g: 0, b: 0, count: 0 };
      bins.set(key, bin);
    }
    bin.r += r;
    bin.g += g;
    bin.b += b;
    bin.count++;
  }
  const colors = [...bins.values()];
  if (!colors.length) return null;
  for (const c of colors) {
    c.r /= c.count;
    c.g /= c.count;
    c.b /= c.count;
  }
  const best = (score: (c: Bucket) => number) => colors.reduce((a, b) => (score(b) > score(a) ? b : a));
  const accent = ({ r, g, b, count }: Bucket) => Math.sqrt(count) * (32 + Math.max(r, g, b) - Math.min(r, g, b));
  const primary = best(accent);
  const secondary = best(c => accent(c) * Math.hypot(c.r - primary.r, c.g - primary.g, c.b - primary.b));
  return [primary, secondary, best(c => c.count)].map(
    ({ r, g, b }) => Math.round(r) * 65536 + Math.round(g) * 256 + Math.round(b)
  );
}

export function createVideoSamples(video: HTMLVideoElement, instance: Kawarp, visible: () => boolean) {
  let generation = 0;
  let source = video.currentSrc;
  let lastRequest = -Infinity;
  let disposed = false;
  type Sample = { pixels: Uint8ClampedArray; highlight: number; time: number; at: number };
  let latest: Sample | null = null;
  let dimAt = -Infinity;
  let dimTime = -1;
  let pending: Promise<Sample | null> | null = null;
  const reset = () => {
    generation++;
    source = video.currentSrc;
    latest = null;
    dimAt = -Infinity;
    dimTime = -1;
    lastRequest = -Infinity;
  };
  const available = () =>
    !disposed && visible() && !video.seeking && !video.ended && !video.error && video.readyState >= 2;
  function read(size: number) {
    if (source !== video.currentSrc) reset();
    if (pending) return pending;
    const token = generation;
    const time = video.currentTime;
    pending = instance
      .sampleSource(size)
      .then(bytes => {
        if (!bytes || token !== generation || source !== video.currentSrc || !available()) return null;
        const pixels = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        latest = { pixels, highlight: measureHighlightLuminance(pixels), time, at: performance.now() };
        return latest;
      })
      .catch(() => null)
      .finally(() => {
        pending = null;
      });
    return pending;
  }
  function request(event: Event) {
    if (event.defaultPrevented || !event.cancelable || !available()) return;
    const id = (event as CustomEvent).detail;
    if (typeof id !== "string" || !/^[0-9]{1,15}$/.test(id)) return;
    if (video.currentSrc !== source) reset();
    const now = performance.now();
    if (now - lastRequest < 250) return;
    lastRequest = now;
    event.preventDefault();
    const token = generation;
    const send = (sample: Sample | null) => {
      if (!sample || !available() || token !== generation || video.currentSrc !== source) return;
      const colors = swatches(sample.pixels);
      if (colors)
        video.dispatchEvent(
          new CustomEvent(RESPONSE, {
            detail: JSON.stringify([id, ...colors, sample.highlight]),
          })
        );
    };
    if (latest && (latest.time === video.currentTime || now - latest.at <= 150)) send(latest);
    else void read(32).then(send);
  }
  video.addEventListener(REQUEST, request);
  video.addEventListener("seeking", reset);
  video.addEventListener("emptied", reset);
  return {
    dim(now: number, interval: number, size: number, apply: (gain: number) => void) {
      if (!available()) return;
      if (video.currentSrc !== source) reset();
      if (now - dimAt < interval || dimTime === video.currentTime) return;
      dimAt = now;
      const accept = (sample: Sample | null) => {
        if (!sample || sample !== latest) return;
        dimTime = sample.time;
        apply(sample.highlight);
      };
      if (latest && latest.time !== dimTime && now - latest.at < interval) accept(latest);
      else void read(size).then(accept);
    },
    dispose() {
      disposed = true;
      reset();
      video.removeEventListener(REQUEST, request);
      video.removeEventListener("seeking", reset);
      video.removeEventListener("emptied", reset);
    },
  };
}
