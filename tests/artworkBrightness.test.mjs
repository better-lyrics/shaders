import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const moduleUrl = source => {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
  });
  return `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`;
};
const logger = moduleUrl(readFileSync(new URL("../shared/utils/logger.ts", import.meta.url), "utf8"));
const pageFetch = moduleUrl(readFileSync(new URL("../shared/utils/pageFetch.ts", import.meta.url), "utf8"));
const source = readFileSync(new URL("../contents/lib/artworkBrightness.ts", import.meta.url), "utf8")
  .replace("@/shared/utils/logger", logger)
  .replace("@/shared/utils/pageFetch", pageFetch);
const { measureHighlightLuminance, brightnessForHighlight } = await import(moduleUrl(source));

const grayPixels = levels => Uint8ClampedArray.from(levels.flatMap(level => [level, level, level, 255]));

test("returns the 90th percentile luminance regardless of pixel order", () => {
  const levels = Array.from({ length: 100 }, (_, index) => index * 2);
  const expected = Math.fround(((0.2126 + 0.7152 + 0.0722) * 180) / 255);
  assert.equal(measureHighlightLuminance(grayPixels(levels)), expected);
  assert.equal(measureHighlightLuminance(grayPixels(levels.reverse())), expected);
});

test("handles empty, single-pixel and flat frames", () => {
  assert.equal(measureHighlightLuminance(new Uint8ClampedArray(0)), 0);
  assert.equal(
    measureHighlightLuminance(grayPixels([255])),
    measureHighlightLuminance(grayPixels(Array(1024).fill(255)))
  );
});

test("does not mutate the sampled pixels", () => {
  const pixels = grayPixels([200, 10, 90, 40]);
  const original = pixels.slice();
  measureHighlightLuminance(pixels);
  assert.deepEqual(pixels, original);
});

test("dims white to the strength target and leaves dark frames alone", () => {
  const white = measureHighlightLuminance(grayPixels([255]));
  assert.ok(Math.abs(white - 1) < 1e-6);
  assert.ok(Math.abs(brightnessForHighlight(white, 0.3) - 0.76) < 1e-6);
  assert.equal(brightnessForHighlight(0.2, 0.3), 1);
});

const samplesSource = readFileSync(new URL("../contents/lib/videoSamples.ts", import.meta.url), "utf8");
const { createVideoSamples } = await import(moduleUrl(samplesSource.replace("./artworkBrightness", moduleUrl(source))));

function samplingFixture() {
  const video = Object.assign(new EventTarget(), { currentTime: 1, currentSrc: "first", readyState: 4 });
  const responses = [];
  video.addEventListener("blyrics:video-colors:v1", event => responses.push(JSON.parse(event.detail)));
  const reads = [];
  const provider = createVideoSamples(
    video,
    {
      sampleSource: () => new Promise(resolve => reads.push(resolve)),
    },
    () => true
  );
  const request = (id = "1") =>
    !video.dispatchEvent(new CustomEvent("blyrics:video-palette:v1", { detail: id, cancelable: true }));
  return { video, provider, reads, responses, request };
}

test("one read supplies both dimming and the requesting theme without exposing pixels", async () => {
  const { provider, reads, request, responses } = samplingFixture();
  let brightness;
  provider.dim(0, 100, 32, value => {
    brightness = value;
  });
  assert.equal(request(), true);
  assert.equal(reads.length, 1);
  reads[0](grayPixels([128, 128, 255]));
  await new Promise(setImmediate);
  assert.deepEqual(responses, [["1", 0x808080, 0xffffff, 0x808080, 1]]);
  assert.equal(brightness, 1);
  provider.dim(500, 100, 32, () => assert.fail("paused frame resampled"));
  assert.equal(reads.length, 1);
  provider.dispose();
  assert.equal(request(), false);
});

test("ignore stale results across seeks, source changes and disposal", async () => {
  for (const change of ["seek", "source", "dispose"]) {
    const { provider, video, reads, request, responses } = samplingFixture();
    assert.equal(request("bad"), false);
    assert.equal(request(), true);
    if (change === "seek") video.dispatchEvent(new Event("seeking"));
    if (change === "source") video.currentSrc = "second";
    if (change === "dispose") provider.dispose();
    reads[0](grayPixels([255]));
    await new Promise(setImmediate);
    assert.deepEqual(responses, []);
    provider.dispose();
  }
});
