/**
 * A decoded track written back out as 16-bit PCM WAV, with a gain applied to
 * every sample.
 *
 * This is how a media element whose `volume` the platform will not let a page
 * set (iPhone Safari) still plays the ambient bed at the level the device asked
 * for: the level travels in the samples (`./mediaElementLoop`). Lossless, so the
 * loop keeps the seamless wrap the shipped master was authored for.
 */

export interface PcmSource {
  numberOfChannels: number;
  sampleRate: number;
  length: number;
  getChannelData(channel: number): Float32Array;
}

const HEADER_BYTES = 44;

export function encodeWav(source: PcmSource, gain: number): ArrayBuffer {
  const channels = Math.max(1, source.numberOfChannels);
  const frames = source.length;
  const dataBytes = frames * channels * 2;
  const out = new ArrayBuffer(HEADER_BYTES + dataBytes);
  const view = new DataView(out);
  const text = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) view.setUint8(offset + index, value.charCodeAt(index));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, source.sampleRate, true);
  view.setUint32(28, source.sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, dataBytes, true);

  const scale = Number.isFinite(gain) ? Math.max(0, gain) : 0;
  const data = Array.from({ length: channels }, (_, channel) => source.getChannelData(Math.min(channel, source.numberOfChannels - 1)));
  const samples = new Int16Array(out, HEADER_BYTES, frames * channels);
  let cursor = 0;
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const value = Math.max(-1, Math.min(1, data[channel][frame] * scale));
      samples[cursor] = value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff);
      cursor += 1;
    }
  }
  return out;
}
