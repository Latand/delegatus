import { describe, expect, test } from "bun:test";

import { encodeWav } from "./wavEncode";

describe("encodeWav", () => {
  test("writes a 16-bit PCM header and the samples scaled by the gain, interleaved", () => {
    const left = Float32Array.from([1, -1, 0.5]);
    const right = Float32Array.from([0, 0.25, -0.5]);
    const out = encodeWav({ numberOfChannels: 2, sampleRate: 48_000, length: 3, getChannelData: (channel) => (channel === 0 ? left : right) }, 0.5);
    const view = new DataView(out);
    const ascii = (offset: number) => String.fromCharCode(...new Uint8Array(out, offset, 4));
    expect(ascii(0)).toBe("RIFF");
    expect(ascii(8)).toBe("WAVE");
    expect(ascii(36)).toBe("data");
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(2);
    expect(view.getUint32(24, true)).toBe(48_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(12);
    expect(out.byteLength).toBe(44 + 12);
    const samples = Array.from({ length: 6 }, (_, index) => view.getInt16(44 + index * 2, true));
    expect(samples).toEqual([16384, 0, -16384, 4096, 8192, -8192]);
  });

  test("clips instead of wrapping, and treats a bad gain as silence", () => {
    const data = Float32Array.from([1]);
    const loud = new DataView(encodeWav({ numberOfChannels: 1, sampleRate: 8_000, length: 1, getChannelData: () => data }, 3));
    expect(loud.getInt16(44, true)).toBe(0x7fff);
    const silent = new DataView(encodeWav({ numberOfChannels: 1, sampleRate: 8_000, length: 1, getChannelData: () => data }, Number.NaN));
    expect(silent.getInt16(44, true)).toBe(0);
  });
});
