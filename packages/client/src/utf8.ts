/**
 * UTF-8 as the Encoding Standard defines it, written out because a phone's
 * engine is not sure to provide `TextEncoder` and `TextDecoder`. The results
 * match theirs exactly: a lone surrogate encodes as U+FFFD, a malformed byte
 * sequence decodes as U+FFFD per maximal bad run, and a leading byte-order
 * mark is dropped. `test/utf8.test.ts` checks this against the real ones.
 */

const REPLACEMENT = 0xfffd;

/** The UTF-8 bytes of `text`, as `new TextEncoder().encode(text)` gives them. */
export function utf8Encode(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    let point = text.charCodeAt(index);
    if (point >= 0xd800 && point <= 0xdfff) {
      const next = text.charCodeAt(index + 1);
      if (point <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        point = 0x10000 + ((point - 0xd800) << 10) + (next - 0xdc00);
        index += 1;
      } else {
        point = REPLACEMENT;
      }
    }
    if (point < 0x80) {
      bytes.push(point);
    } else if (point < 0x800) {
      bytes.push(0xc0 | (point >> 6), 0x80 | (point & 0x3f));
    } else if (point < 0x10000) {
      bytes.push(0xe0 | (point >> 12), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
    } else {
      bytes.push(
        0xf0 | (point >> 18),
        0x80 | ((point >> 12) & 0x3f),
        0x80 | ((point >> 6) & 0x3f),
        0x80 | (point & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/** How many bytes `utf8Encode(text)` would give, without building them. */
export function utf8Length(text: string): number {
  let length = 0;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit < 0x80) {
      length += 1;
    } else if (unit < 0x800) {
      length += 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 4;
        index += 1;
      } else {
        length += 3;
      }
    } else {
      // The rest of the BMP, and a lone low surrogate, which becomes U+FFFD.
      length += 3;
    }
  }
  return length;
}

/** The text of `bytes`, as `new TextDecoder().decode(bytes)` reads them. */
export function utf8Decode(bytes: Uint8Array): string {
  let out = "";
  let needed = 0;
  let seen = 0;
  let point = 0;
  let lower = 0x80;
  let upper = 0xbf;
  const emit = (value: number) => {
    out += String.fromCodePoint(value);
  };
  let index = 0;
  while (index < bytes.length) {
    const byte = bytes[index] as number;
    if (needed === 0) {
      if (byte <= 0x7f) {
        emit(byte);
      } else if (byte >= 0xc2 && byte <= 0xdf) {
        needed = 1;
        point = byte & 0x1f;
      } else if (byte >= 0xe0 && byte <= 0xef) {
        if (byte === 0xe0) {
          lower = 0xa0;
        } else if (byte === 0xed) {
          upper = 0x9f;
        }
        needed = 2;
        point = byte & 0x0f;
      } else if (byte >= 0xf0 && byte <= 0xf4) {
        if (byte === 0xf0) {
          lower = 0x90;
        } else if (byte === 0xf4) {
          upper = 0x8f;
        }
        needed = 3;
        point = byte & 0x07;
      } else {
        emit(REPLACEMENT);
      }
      index += 1;
      continue;
    }
    if (byte < lower || byte > upper) {
      // The sequence broke off: one replacement, and this byte is read again on its own.
      needed = 0;
      seen = 0;
      point = 0;
      lower = 0x80;
      upper = 0xbf;
      emit(REPLACEMENT);
      continue;
    }
    lower = 0x80;
    upper = 0xbf;
    point = (point << 6) | (byte & 0x3f);
    seen += 1;
    index += 1;
    if (seen === needed) {
      emit(point);
      needed = 0;
      seen = 0;
      point = 0;
    }
  }
  if (needed !== 0) {
    emit(REPLACEMENT);
  }
  return out.charCodeAt(0) === 0xfeff ? out.slice(1) : out;
}
