/**
 * The phone's `Base64Decoder` for the terminal client: standard base64 to
 * bytes, written out because React Native neither provides nor declares
 * `atob`. Input outside the alphabet, or of an impossible length, throws, as
 * a browser's `atob` does, so a malformed frame fails the same way on both.
 */
import type { Base64Decoder } from "@oncue/client";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const VALUE = new Map([...ALPHABET].map((char, index) => [char, index]));

export const decodeBase64: Base64Decoder = (data) => {
  const clean = data.replace(/[\t\n\f\r ]/g, "");
  const padded = clean.length % 4 === 0 ? clean : null;
  if (padded === null && clean.length % 4 === 1) {
    throw new Error("invalid base64 length");
  }
  const body = clean.replace(/={1,2}$/, "");
  if (body.includes("=") || (padded !== null && clean.length - body.length > 2)) {
    throw new Error("invalid base64 padding");
  }
  const out = new Uint8Array(Math.floor((body.length * 3) / 4));
  let bits = 0;
  let buffer = 0;
  let at = 0;
  for (const char of body) {
    const value = VALUE.get(char);
    if (value === undefined) {
      throw new Error("invalid base64 character");
    }
    // At most 13 bits are ever pending, so the mask only stops the shift overflowing.
    buffer = ((buffer << 6) | value) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at] = (buffer >> bits) & 0xff;
      at += 1;
    }
  }
  return out;
};
