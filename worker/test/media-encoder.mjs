// First-party media bytes: no corpus, encoder, download or child process. Both
// functions are pure, so the same source always produces the same bytes.

function bitWriter() {
  const bytes = [];
  let bits = 0;
  const writer = {
    u(value, count) {
      for (let i = count - 1; i >= 0; i--, bits++) {
        if (bits % 8 === 0) bytes.push(0);
        if ((value >>> i) & 1) bytes[bytes.length - 1] |= 0x80 >> (bits % 8);
      }
      return writer;
    },
    // H.264 unsigned Exp-Golomb.
    ue(value) {
      const length = 32 - Math.clz32(value + 1);
      return writer.u(0, length - 1).u(value + 1, length);
    },
    align() { while (bits % 8) writer.u(0, 1); return writer; },
    raw(values) { writer.align(); for (const value of values) bytes.push(value); bits += values.length * 8; return writer; },
    trailing() { return writer.u(1, 1).align(); },
    bytes: () => bytes,
  };
  return writer;
}

/** One second of 440 Hz: MPEG-1 Layer III, mono, 44.1 kHz, 64 kbit/s, one spectral line per granule. */
export function toneMp3() {
  const LINE = 11; // Centre (11 + 0.5) * 22050 / 576 = 440.2 Hz.
  const GAIN = 202; // One quantized step at 2^((202 - 210) / 4).
  const frames = [];
  let owed = 0;
  for (let frame = 0; frame < 39; frame++) {
    owed += 144 * 64_000 % 44_100;
    const padding = owed >= 44_100 ? 1 : 0;
    owed -= padding * 44_100;
    const spectrum = bitWriter();
    const side = bitWriter().u(0, 9 + 5 + 4); // No bit reservoir, no shared scale factors.
    for (let granule = 0; granule < 2; granule++) {
      const pairs = (LINE + 1) / 2;
      // Huffman table 1: (0,0) is "1", (0,1) is "001" and a sign. The sign advances the
      // phase by (LINE + 0.5) * pi per granule, so consecutive windows add up to one tone.
      for (let pair = 1; pair < pairs; pair++) spectrum.u(1, 1);
      spectrum.u(1, 3).u([0, 0, 1, 1][(frame * 2 + granule) % 4], 1);
      side.u(pairs - 1 + 4, 12).u(pairs, 9).u(GAIN, 8).u(0, 4).u(0, 1).u(1, 5).u(1, 5).u(1, 5).u(0, 4 + 3).u(0, 3);
    }
    const bytes = Buffer.alloc(208 + padding);
    bytes.set([0xff, 0xfb, 0x50 | padding << 1, 0xc0, ...side.bytes(), ...spectrum.bytes()]);
    frames.push(bytes);
  }
  return Buffer.concat(frames);
}

const BARS = [[235, 128, 128], [210, 16, 146], [170, 166, 16], [145, 54, 34], [106, 202, 222], [81, 90, 240], [41, 240, 110], [16, 128, 128]];

function nal(header, payload) {
  const bytes = [header];
  let zeros = 0;
  for (const byte of payload) {
    if (zeros >= 2 && byte <= 3) { bytes.push(3); zeros = 0; } // Emulation prevention.
    bytes.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(bytes);
}

function box(type, ...parts) {
  const body = Buffer.concat(parts.map((part) => Buffer.from(part)));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length + 8);
  return Buffer.concat([size, Buffer.from(type, "latin1"), body]);
}
const u16 = (...values) => values.flatMap((value) => [value >> 8 & 255, value & 255]);
const u32 = (...values) => values.flatMap((value) => [value >>> 24, value >>> 16 & 255, value >>> 8 & 255, value & 255]);
const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

/** One second of moving colour bars: 64x48 at 10 fps, constrained baseline H.264, uncompressed I_PCM only. */
export function barsMp4() {
  const sps = nal(0x67, bitWriter().u(66, 8).u(0xc0, 8).u(30, 8).ue(0).ue(0).ue(2).ue(1).u(0, 1).ue(3).ue(2).u(1, 1).u(0, 3).trailing().bytes());
  const pps = nal(0x68, bitWriter().ue(0).ue(0).u(0, 2).ue(0).ue(0).ue(0).u(0, 3).ue(0).ue(0).ue(0).u(1, 1).u(0, 2).trailing().bytes());
  const samples = [];
  for (let frame = 0; frame < 10; frame++) {
    const slice = bitWriter().ue(0).ue(7).ue(0).u(0, 4).ue(frame % 2).u(0, 2).ue(0).ue(1);
    for (let block = 0; block < 12; block++) {
      const plane = (component, size) => Array.from({ length: size * size }, (_, i) =>
        BARS[((block % 4) * 2 + Math.floor((i % size) * 2 / size) + frame) % 8][component]);
      slice.ue(25).raw(plane(0, 16)).raw(plane(1, 8)).raw(plane(2, 8));
    }
    const unit = nal(0x65, slice.trailing().bytes());
    samples.push(Buffer.concat([Buffer.from(u32(unit.length)), unit]));
  }
  const avcC = box("avcC", [1, 66, 0xc0, 30, 0xff, 0xe1], u16(sps.length), sps, [1], u16(pps.length), pps);
  const avc1 = box("avc1", u32(0), u16(0, 1), u32(0, 0, 0, 0), u16(64, 48), u32(0x480000, 0x480000, 0), u16(1), Buffer.alloc(32), u16(24, 0xffff), avcC);
  const movie = (offset) => box("moov",
    box("mvhd", u32(0, 0, 0, 1000, 1000, 0x10000), u16(0x100, 0), u32(0, 0), MATRIX, u32(0, 0, 0, 0, 0, 0, 2)),
    box("trak",
      box("tkhd", u32(3, 0, 0, 1, 0, 1000, 0, 0), u16(0, 0, 0, 0), MATRIX, u32(64 << 16, 48 << 16)),
      box("mdia",
        box("mdhd", u32(0, 0, 0, 1000, 1000), u16(0x55c4, 0)),
        box("hdlr", u32(0, 0), Buffer.from("vide"), u32(0, 0, 0), [0]),
        box("minf", box("vmhd", u32(1), u16(0, 0, 0, 0)), box("dinf", box("dref", u32(0, 1), box("url ", u32(1)))),
          box("stbl", box("stsd", u32(0, 1), avc1), box("stts", u32(0, 1, samples.length, 100)), box("stsc", u32(0, 1, 1, samples.length, 1)),
            box("stsz", u32(0, 0, samples.length, ...samples.map((sample) => sample.length))), box("stco", u32(0, 1, offset)))))));
  const type = box("ftyp", Buffer.from("isom"), u32(0x200), Buffer.from("isomiso2avc1mp41"));
  return Buffer.concat([type, movie(type.length + movie(0).length + 8), box("mdat", ...samples)]);
}
