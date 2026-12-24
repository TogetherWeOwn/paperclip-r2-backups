import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { barsMp4, toneMp3 } from "./media-encoder.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const MEDIA = [
  { name: "case-audio.mp3", contentType: "audio/mpeg", encode: toneMp3, sha256: "187740f8c290660d788a09775293b9b1b59b459e191139cc3983567d1853f0a8" },
  { name: "case-video.mp4", contentType: "video/mp4", encode: barsMp4, sha256: "3b471f9e0e911421f23765fde6cd6a0c27dfc9c7e0bee3985e475b6f54c5c710" },
];

/** Every byte comes from media-encoder.mjs and must match its reviewed digest. No corpus, PATH lookup or skip. */
export async function mediaFixtures(artifacts) {
  const media = MEDIA.map((file) => ({ ...file, bytes: file.encode() }));
  await writeFile(new URL("media-sources.json", artifacts), JSON.stringify({
    generation: "first-party", generator: "worker/test/media-encoder.mjs", node: process.version,
    files: media.map(({ name, contentType, bytes, encode, sha256: pin }) =>
      ({ name, contentType, encoder: encode.name, bytes: bytes.length, sha256: sha256(bytes), pin })),
  }, null, 2));
  for (const { name, bytes, sha256: pin } of media) assert.equal(sha256(bytes), pin, name);
  return media.map(({ name, bytes, contentType }) => [name, bytes, contentType]);
}

export async function qualifyMedia(cdp, evaluate, name, record, responses, expected) {
  const tag = name.endsWith(".mp3") ? "audio" : "video";
  record.actual = await evaluate(`
    const media = () => document.querySelector('.q-dialog ${tag}');
    await wait(() => media()?.readyState >= 2 || !!media()?.error, 'Media decode');
    const element = media();
    if (element.error) throw new Error('Media decode error ' + element.error.code);
    const initial = {controls:element.controls, duration:element.duration, readyState:element.readyState,
      source:element.currentSrc, width:element.videoWidth || null, height:element.videoHeight || null};
    element.muted = true;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Media play deadline')), 10000);
      element.play().then(resolve, reject).finally(() => clearTimeout(timer));
    });
    await wait(() => element.currentTime > 0.1 && !element.paused, 'Media playback progression');
    const progressed = element.currentTime;
    element.pause();
    element.currentTime = 0.5;
    await wait(() => !element.seeking && Math.abs(element.currentTime - 0.5) < 0.05, 'Media seek');
    let pixels = null;
    if (${JSON.stringify(tag)} === 'video') {
      const canvas = document.createElement('canvas'); canvas.width = 64; canvas.height = 48;
      const context = canvas.getContext('2d'); context.drawImage(element, 0, 0, 64, 48);
      const data = context.getImageData(0, 0, 64, 48).data;
      pixels = {colored:0, min:255, max:0};
      for (let i = 0; i < data.length; i += 4) {
        if (Math.max(data[i], data[i+1], data[i+2]) - Math.min(data[i], data[i+1], data[i+2]) > 30) pixels.colored++;
        pixels.min = Math.min(pixels.min, data[i], data[i+1], data[i+2]);
        pixels.max = Math.max(pixels.max, data[i], data[i+1], data[i+2]);
      }
    }
    let tone = null;
    if (${JSON.stringify(tag)} === 'audio') {
      const encoded = await (await fetch(element.currentSrc)).arrayBuffer();
      const samples = (await new OfflineAudioContext(1, 1, 44100).decodeAudioData(encoded)).getChannelData(0);
      let peak = 0, energy = 0, re = 0, im = 0;
      for (let i = 0; i < samples.length; i++) {
        peak = Math.max(peak, Math.abs(samples[i]));
        energy += samples[i] ** 2;
        re += samples[i] * Math.cos(2 * Math.PI * 440 * i / 44100);
        im += samples[i] * Math.sin(2 * Math.PI * 440 * i / 44100);
      }
      tone = {samples:samples.length, peak, share440:2 * (re ** 2 + im ** 2) / (samples.length * energy)};
    }
    return {...initial, progressed, paused:element.paused, seeked:element.currentTime,
      error:element.error?.code || null, pixels, tone};
  `);
  assert.equal(record.actual.controls, true);
  assert.ok(record.actual.source.startsWith("blob:"), "Use the unchanged client's object-URL media path");
  assert.ok(record.actual.duration >= 0.9 && record.actual.duration <= 1.2);
  assert.ok(record.actual.progressed > 0.1);
  assert.equal(record.actual.paused, true);
  assert.ok(Math.abs(record.actual.seeked - 0.5) < 0.05);
  assert.equal(record.actual.error, null);
  if (tag === "audio") {
    assert.ok(record.actual.tone.peak > 0.05, "Decoded audio must contain the authored tone, not silence");
    assert.ok(record.actual.tone.share440 > 0.6, "One windowed spectral line puts two thirds of its energy at 440 Hz");
  }
  if (tag === "video") {
    assert.equal(record.actual.width, 64);
    assert.equal(record.actual.height, 48);
    assert.ok(record.actual.pixels.colored > 100);
    assert.ok(record.actual.pixels.max - record.actual.pixels.min > 100, "Decoded video must contain the authored pattern, not a blank frame");
  }
  // Read the responses only now: the object can finish loading after the preview opens.
  const response = responses().findLast(response => new URL(response.url).pathname === `/api/buckets/BACKUPS/${Buffer.from(expected.key).toString("base64")}`);
  assert.ok(response, "Media object request observed");
  const body = await cdp.call("Network.getResponseBody", { requestId: response.requestId });
  const bytes = Buffer.from(body.body, body.base64Encoded ? "base64" : "utf8");
  record.transfer = { status: response.status, mimeType: response.mimeType, bytes: bytes.length,
    sha256: sha256(bytes), equal: bytes.equals(expected.bytes) };
  assert.equal(record.transfer.status, 200);
  assert.equal(record.transfer.mimeType, expected.contentType);
  assert.equal(record.transfer.equal, true);
}
