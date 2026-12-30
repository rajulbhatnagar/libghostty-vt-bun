// Turns stored pixels into red, green, blue, and alpha. `into` has one number for each pixel.

// Every platform here is little-endian, so red is in the lowest byte.
export const toRgba: Readonly<Record<"rgb" | "grayAlpha" | "gray", (from: Uint8Array, into: Uint32Array) => void>> = {
  rgb(from, into) {
    for (let i = 0, at = 0; i < into.length; i++, at += 3) into[i] = from[at]! | (from[at + 1]! << 8) | (from[at + 2]! << 16) | 0xff000000;
  },
  grayAlpha(from, into) {
    for (let i = 0; i < into.length; i++) into[i] = (from[i * 2]! * 0x010101) | (from[i * 2 + 1]! << 24);
  },
  gray(from, into) {
    for (let i = 0; i < into.length; i++) into[i] = (from[i]! * 0x010101) | 0xff000000;
  },
};
