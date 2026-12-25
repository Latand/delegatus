/** A short, pure fingerprint of a string: 64 bits as 16 hex digits. It tells
    one value from another; it is no proof against a chosen collision, so
    nothing that grants access rests on it alone. Runs in the browser without
    `crypto.subtle`, which a plain-http origin does not have. */
export function fingerprint(text: string): string {
  const [high, low] = halves(text);
  return hex(high) + hex(low);
}

/** The fingerprint of a set of strings, whatever order they arrive in. */
export function setFingerprint(): { add(text: string): void; value(): string } {
  let high = 0;
  let low = 0;
  return {
    add(text) {
      const [left, right] = halves(text);
      high = (high + left) >>> 0;
      low = (low + right) >>> 0;
    },
    value: () => hex(high) + hex(low),
  };
}

const hex = (value: number) => value.toString(16).padStart(8, "0");

function halves(text: string): [number, number] {
  let left = 0xdeadbeef;
  let right = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    left = Math.imul(left ^ code, 2654435761);
    right = Math.imul(right ^ code, 1597334677);
  }
  left = Math.imul(left ^ (left >>> 16), 2246822507) ^ Math.imul(right ^ (right >>> 13), 3266489909);
  right = Math.imul(right ^ (right >>> 16), 2246822507) ^ Math.imul(left ^ (left >>> 13), 3266489909);
  return [left >>> 0, right >>> 0];
}
