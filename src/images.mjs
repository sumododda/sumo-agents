import { execFile, spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';

/**
 * Pictures for the chat, as the API takes them: the media type, told from the
 * first bytes rather than the name, and the bytes in base64. They come from
 * the clipboard — macOS's, read with osascript — or from files dropped on the
 * terminal, which arrive pasted as their paths.
 */

/** The most the API takes of one image, base64 encoded. */
export const MAX_IMAGE_BYTES = 10_000_000;
const NAMES = /\.(png|jpe?g|gif|webp)$/i;

const KINDS = [
  ['image/png', (b) => b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))],
  ['image/jpeg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['image/gif', (b) => /^GIF8[79]a/.test(b.toString('latin1', 0, 6))],
  ['image/webp', (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'],
];

/** Bytes as an image to send, or null when they are none the API reads; one too big to send is said back. */
function imageOf(bytes) {
  const mediaType = KINDS.find(([, is]) => is(bytes))?.[0];
  if (!mediaType) return null;
  tooBig(bytes.length);
  return { mediaType, data: bytes.toString('base64') };
}

/** The longest a side may be, in pixels: past twenty pictures in one request the API refuses any with a longer one. */
export const MAX_PICTURE_SIDE = 3000;

/** A picture's width and height in pixels, read from its header; null where it is cut short or says none. */
function sizeOf(bytes, mediaType) {
  if (mediaType === 'image/png') return bytes.length >= 24 ? [bytes.readUInt32BE(16), bytes.readUInt32BE(20)] : null;
  if (mediaType === 'image/gif') return bytes.length >= 10 ? [bytes.readUInt16LE(6), bytes.readUInt16LE(8)] : null;
  if (mediaType === 'image/webp') {
    if (bytes.length < 30) return null;
    const kind = bytes.toString('latin1', 12, 16);
    if (kind === 'VP8X') return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)];
    if (kind === 'VP8L') return [1 + (bytes.readUInt16LE(21) & 0x3fff), 1 + ((bytes.readUInt32LE(21) >>> 14) & 0x3fff)];
    return kind === 'VP8 ' ? [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff] : null;
  }
  // A JPEG is segments, each saying its length; the frame header among them (SOF, not the tables that share its range) holds the height, then the width.
  for (let at = 2; at + 9 <= bytes.length; ) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)];
    // A fill byte, or a marker with nothing after it, is stepped over; any other is followed by its length.
    at += marker === 0xff ? 1 : marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9) ? 2 : 2 + Math.max(2, bytes.readUInt16BE(at + 2));
  }
  return null;
}

/**
 * A file's bytes as a picture the API reads — its kind, told from the first bytes rather than the name, its size in pixels
 * (0 by 0 where the header does not say) and its size once encoded — or null when they are no such picture.
 */
export function pictureOf(bytes) {
  const mediaType = KINDS.find(([, is]) => is(bytes))?.[0];
  if (!mediaType) return null;
  const [width, height] = sizeOf(bytes, mediaType) ?? [0, 0];
  return { mediaType, width, height, encoded: Math.ceil(bytes.length / 3) * 4 };
}

/** Said from the raw size, so a file too big to send is never read whole or encoded. */
function tooBig(size) {
  const encoded = Math.ceil(size / 3) * 4;
  if (encoded > MAX_IMAGE_BYTES) throw new Error(`that image is too big — ${(encoded / 1e6).toFixed(1)} MB encoded, and the API takes ${MAX_IMAGE_BYTES / 1e6} MB`);
}

/** What osascript prints for the clipboard as PNG: `«data PNGf89504E47…»`. It fails when there is no image on it. */
const readMacClipboard = async () => (await promisify(execFile)('osascript', ['-e', 'the clipboard as «class PNGf»'], { maxBuffer: 4 * MAX_IMAGE_BYTES, timeout: 10_000 })).stdout;

/** The image on the clipboard, or null when there is none. `read` is swapped in tests. */
export async function clipboardImage(read = readMacClipboard) {
  let printed;
  try {
    printed = await read();
  } catch (cause) {
    // Too much to read is an image too big to send, not an empty clipboard.
    if (cause.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error(`that image is too big — the API takes ${MAX_IMAGE_BYTES / 1e6} MB encoded`);
    // No osascript is no Mac, not an empty clipboard: say what does work here.
    if (cause.code === 'ENOENT') throw new Error('pasting an image from the clipboard needs macOS — drop the image file on the box instead');
    return null;
  }
  const hex = /«data PNGf([0-9A-Fa-f]+)»/.exec(printed)?.[1];
  return hex ? imageOf(Buffer.from(hex, 'hex')) : null;
}

/**
 * The words of a paste the way a terminal writes dropped paths: a space or quote kept with a backslash, or the whole path in quotes.
 * Only a plain space, tab or line end parts them — a screenshot's name holds a narrow no-break space that no terminal escapes.
 */
const wordsOf = (text) => (text.trim().match(/'[^']*'|"[^"]*"|(?:\\.|[^ \t\r\n\\'"])+/g) ?? []).map((w) => (/^['"]/.test(w) ? w.slice(1, -1) : w.replace(/\\(.)/g, '$1')));

/** The images a paste is, when every word of it is the path of an image file; null when it is text. */
export function droppedImages(text) {
  const paths = wordsOf(text);
  const stats = paths.map((p) => (isAbsolute(p) && NAMES.test(p) ? statSync(p, { throwIfNoEntry: false }) : undefined));
  if (paths.length === 0 || !stats.every((s) => s?.isFile())) return null;
  for (const s of stats) tooBig(s.size);
  const images = paths.map((p) => imageOf(readFileSync(p)));
  return images.every(Boolean) ? images : null;
}

/** The commands that put text on the clipboard, by platform: the first one that is there takes it. */
const COPIERS = process.platform === 'darwin' ? [['pbcopy']] : [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']];

/** Text to the clipboard, exactly as given. False when no command here takes it — the caller has the terminal to ask instead. */
export async function copyText(text, copiers = COPIERS) {
  for (const [command, ...args] of copiers) {
    const taken = await new Promise((resolve) => {
      const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', () => resolve(false));
      child.on('close', (status) => resolve(status === 0));
      child.stdin.on('error', () => {});
      child.stdin.end(text);
    });
    if (taken) return true;
  }
  return false;
}
