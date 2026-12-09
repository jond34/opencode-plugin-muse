import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import decodeJpeg, { init as initJpegDecode } from "@jsquash/jpeg/decode.js";
import encodeJpeg, { init as initJpegEncode } from "@jsquash/jpeg/encode.js";
import optimisePng, { init as initOxiPng } from "@jsquash/oxipng/optimise.js";
import decodePng, { init as initPngDecode } from "@jsquash/png/decode.js";
import resize, { initResize } from "@jsquash/resize/index.js";

/**
 * Pinned image geometry for the prompt path.
 *
 * One decode, one Lanczos3 pass, one encode. PNG stays PNG, JPEG stays JPEG.
 * An image that already fits the target edge and pixel budget keeps its exact
 * bytes: no decode, no re-encode, so a known fit cannot be made worse.
 *
 * The only I/O is the one-time, read-only load of the four pinned `.wasm`
 * modules from their installed package directories. Nothing here writes,
 * fetches, or talks to a provider. Input that cannot be resized is returned
 * byte-identical with a factual reason, never dropped and never thrown.
 */

export interface ImageInfo {
  readonly format: "png" | "jpeg" | "gif" | "bmp" | "tiff" | "webp" | "unknown";
  readonly width: number | null;
  readonly height: number | null;
  readonly animated: boolean;
  readonly orientation: number | null;
  readonly note?: string;
}

export interface PrepareImageOptions {
  readonly maxLongEdge: number;
  /**
   * Token budget for the scaled image. The total-pixel budget is
   * `tokenCap * pixelsPerToken`. Default 4784 tokens, i.e. 4784 * 750 pixels
   * (the Anthropic 4.7 geometry).
   */
  readonly tokenCap?: number;
  /** Default 750. */
  readonly pixelsPerToken?: number;
  /** Re-encode profile; default "ui". Never guess photo from pixels. */
  readonly profile?: "ui" | "photo";
}

export interface PreparedImage {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly changed: boolean;
  readonly reason?:
    | "known-fit"
    | "unsupported-format"
    | "animated"
    | "unknown-geometry"
    | "empty"
    | "too-large"
    | "malformed"
    | "decode-failed";
  readonly disclosure?: string;
  readonly width: number;
  readonly height: number;
  readonly source: ImageInfo;
}

const DEFAULT_TOKEN_CAP = 4784;
const DEFAULT_PIXELS_PER_TOKEN = 750;
const MAX_PIXELS = 40_000_000;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function ascii(bytes: Uint8Array, start: number, length: number): string {
  let text = "";
  for (let i = start; i < start + length && i < bytes.length; i++) text += String.fromCharCode(bytes[i]!);
  return text;
}

function sniff(bytes: Uint8Array): ImageInfo["format"] {
  if (bytes.length >= 8 && PNG_SIGNATURE.every((value, index) => bytes[index] === value)) return "png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (bytes.length >= 6 && ascii(bytes, 0, 3) === "GIF") return "gif";
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "bmp";
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00))
  ) {
    return "tiff";
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "webp";
  return "unknown";
}

function isSofMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

/** Orientation from an APP1 `Exif\0\0` payload, or null when absent or unreadable. */
function readExifOrientation(segment: Uint8Array): number | null {
  if (segment.length < 14 || ascii(segment, 0, 4) !== "Exif") return null;
  const tiff = segment.subarray(6);
  const littleEndian = tiff[0] === 0x49 && tiff[1] === 0x49;
  const bigEndian = tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (!littleEndian && !bigEndian) return null;
  const u16 = (offset: number): number => {
    if (offset < 0 || offset + 2 > tiff.length) return -1;
    return littleEndian
      ? (tiff[offset]! | (tiff[offset + 1]! << 8))
      : ((tiff[offset]! << 8) | tiff[offset + 1]!);
  };
  const u32 = (offset: number): number => {
    if (offset < 0 || offset + 4 > tiff.length) return -1;
    return littleEndian
      ? ((tiff[offset]! | (tiff[offset + 1]! << 8) | (tiff[offset + 2]! << 16) | (tiff[offset + 3]! << 24)) >>> 0)
      : (((tiff[offset]! << 24) | (tiff[offset + 1]! << 16) | (tiff[offset + 2]! << 8) | tiff[offset + 3]!) >>> 0);
  };
  if (u16(2) !== 42) return null;
  const ifd = u32(4);
  if (ifd < 0 || ifd + 2 > tiff.length) return null;
  const count = u16(ifd);
  if (count < 0) return null;
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > tiff.length) break;
    if (u16(entry) === 0x0112) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

function inspectPng(bytes: Uint8Array): ImageInfo {
  const format = "png" as const;
  if (bytes.length < 33) {
    return { format, width: null, height: null, animated: false, orientation: null, note: "truncated before IHDR" };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (ascii(bytes, 12, 4) !== "IHDR") {
    return {
      format,
      width: null,
      height: null,
      animated: false,
      orientation: null,
      note: "first chunk is not IHDR",
    };
  }
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  let animated = false;
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    if (length > bytes.length || offset + 12 + length > bytes.length) break;
    const type = ascii(bytes, offset + 4, 4);
    if (type === "acTL") {
      animated = true;
      break;
    }
    if (type === "IDAT" || type === "IEND") break;
    offset += 12 + length;
  }
  return { format, width, height, animated, orientation: null };
}

function inspectJpeg(bytes: Uint8Array): ImageInfo {
  const format = "jpeg" as const;
  let offset = 2;
  let width: number | null = null;
  let height: number | null = null;
  let orientation: number | null = null;
  let sawSof = false;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let markerOffset = offset;
    let marker = bytes[markerOffset + 1]!;
    while (marker === 0xff && markerOffset + 2 < bytes.length) {
      markerOffset += 1;
      marker = bytes[markerOffset + 1]!;
    }
    offset = markerOffset;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9) break;
    if (offset + 4 > bytes.length) break;
    const length = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
    if (length < 2 || offset + 2 + length > bytes.length) break;
    if (marker === 0xe1 && length >= 8) {
      const found = readExifOrientation(bytes.subarray(offset + 4, offset + 2 + length));
      if (found !== null) orientation = found;
    }
    if (isSofMarker(marker) && length >= 7) {
      height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!;
      sawSof = true;
      break;
    }
    offset += 2 + length;
  }
  if (!sawSof || width === null || height === null) {
    return {
      format,
      width: null,
      height: null,
      animated: false,
      orientation,
      note: "no SOF marker before end of data",
    };
  }
  return { format, width, height, animated: false, orientation };
}

/**
 * Header-only inspection: no decode, no pixel allocation, never throws.
 * `width`/`height` are the stored dimensions; EXIF orientation is reported but
 * not applied here.
 */
export function inspectImage(bytes: Uint8Array): ImageInfo {
  const format = sniff(bytes);
  try {
    if (format === "png") return inspectPng(bytes);
    if (format === "jpeg") return inspectJpeg(bytes);
  } catch {
    return {
      format,
      width: null,
      height: null,
      animated: false,
      orientation: null,
      note: "header could not be read",
    };
  }
  return {
    format,
    width: null,
    height: null,
    animated: false,
    orientation: null,
    note: format === "unknown" ? "unrecognised signature" : "no header parser for this format",
  };
}

/**
 * Cheap container validation with no pixel decode.
 * PNG: chunk lengths in bounds, CRC match, IDAT present, IEND present.
 * JPEG: marker chain reaches EOI, SOF and SOS present.
 */
function validateStructure(bytes: Uint8Array, format: "png" | "jpeg"): string | null {
  if (format === "png") {
    if (bytes.length < 8) return "shorter than the PNG signature";
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 8;
    let sawIdat = false;
    let sawIend = false;
    while (offset + 12 <= bytes.length) {
      const length = view.getUint32(offset);
      if (length > bytes.length) return `chunk length ${length} exceeds file size at offset ${offset}`;
      if (offset + 12 + length > bytes.length) return `chunk at offset ${offset} is truncated`;
      const type = ascii(bytes, offset + 4, 4);
      const stored = view.getUint32(offset + 8 + length);
      const actual = crc32(bytes.subarray(offset + 4, offset + 8 + length)) >>> 0;
      if (stored !== actual) return `CRC mismatch in ${type} chunk at offset ${offset}`;
      if (type === "IDAT") sawIdat = true;
      if (type === "IEND") {
        sawIend = true;
        break;
      }
      offset += 12 + length;
    }
    if (!sawIdat) return "no IDAT chunk";
    if (!sawIend) return "no IEND chunk (truncated PNG)";
    return null;
  }
  let offset = 2;
  let sawSof = false;
  let sawSos = false;
  while (offset + 2 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let markerOffset = offset;
    let marker = bytes[markerOffset + 1]!;
    while (marker === 0xff && markerOffset + 2 < bytes.length) {
      markerOffset += 1;
      marker = bytes[markerOffset + 1]!;
    }
    offset = markerOffset;
    if (marker === 0xd9) return sawSof && sawSos ? null : "EOI before SOF/SOS";
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (offset + 4 > bytes.length) return "truncated marker segment";
    const length = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
    if (length < 2) return "invalid marker segment length";
    if (offset + 2 + length > bytes.length) return "truncated marker segment payload";
    if (isSofMarker(marker)) sawSof = true;
    if (marker === 0xda) sawSos = true;
    offset += 2 + length;
    if (sawSos) {
      // Entropy-coded data follows; scan for EOI without interpreting it.
      for (let i = offset; i < bytes.length - 1; i++) {
        if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) return null;
      }
      return "no EOI marker after SOS (truncated JPEG)";
    }
  }
  return sawSof ? "no SOS marker (truncated JPEG)" : "no SOF or SOS marker";
}

function isSwappedOrientation(orientation: number | null): boolean {
  return orientation !== null && orientation >= 5 && orientation <= 8;
}

function displayedDimensions(info: ImageInfo): { width: number | null; height: number | null } {
  if (info.width === null || info.height === null) return { width: null, height: null };
  return isSwappedOrientation(info.orientation)
    ? { width: info.height, height: info.width }
    : { width: info.width, height: info.height };
}

/**
 * The spike's target for the two Anthropic geometries, in token units:
 * `ceil(width * height / pixelsPerToken) <= tokenCap`.
 */
function targetSize(width: number, height: number, maxLongEdge: number, tokenBudget: number, pixelsPerToken: number) {
  const scale = Math.min(1, maxLongEdge / Math.max(width, height));
  let targetWidth = Math.max(1, Math.round(width * scale));
  let targetHeight = Math.max(1, Math.round(height * scale));
  while (
    Math.ceil((targetWidth * targetHeight) / pixelsPerToken) > tokenBudget &&
    Math.max(targetWidth, targetHeight) > 1
  ) {
    const shrink = Math.sqrt((tokenBudget * pixelsPerToken) / (targetWidth * targetHeight));
    targetWidth = Math.max(1, Math.floor(targetWidth * shrink));
    targetHeight = Math.max(1, Math.floor(targetHeight * shrink));
    if (Math.ceil((targetWidth * targetHeight) / pixelsPerToken) > tokenBudget) {
      if (targetWidth >= targetHeight) targetWidth -= 1;
      else targetHeight -= 1;
    }
  }
  return { width: targetWidth, height: targetHeight };
}

function packageDirectory(name: string): string {
  return dirname(fileURLToPath(import.meta.resolve(`${name}/package.json`)));
}

async function compileWasm(path: string): Promise<WebAssembly.Module> {
  return new WebAssembly.Module(await readFile(path));
}

let wasmReady: Promise<void> | undefined;

/**
 * Compile and initialise the pinned modules from their installed package
 * directories. One shared promise, so concurrent callers cannot double-init.
 * A failed initialisation is not cached, so a later call can retry.
 */
function ensureWasm(): Promise<void> {
  wasmReady ??= (async () => {
    const pngDirectory = packageDirectory("@jsquash/png");
    const jpegDirectory = packageDirectory("@jsquash/jpeg");
    const resizeDirectory = packageDirectory("@jsquash/resize");
    const oxipngDirectory = packageDirectory("@jsquash/oxipng");
    const pngModule = await compileWasm(join(pngDirectory, "codec/pkg/squoosh_png_bg.wasm"));
    const oxipngModule = await compileWasm(join(oxipngDirectory, "codec/pkg/squoosh_oxipng_bg.wasm"));
    const jpegDecodeModule = await compileWasm(join(jpegDirectory, "codec/dec/mozjpeg_dec.wasm"));
    const jpegEncodeModule = await compileWasm(join(jpegDirectory, "codec/enc/mozjpeg_enc.wasm"));
    const resizeModule = await compileWasm(join(resizeDirectory, "lib/resize/pkg/squoosh_resize_bg.wasm"));
    await initPngDecode(pngModule);
    await initOxiPng(oxipngModule);
    await initJpegDecode(jpegDecodeModule);
    await initJpegEncode(jpegEncodeModule);
    await initResize(resizeModule);
  })().catch((error: unknown) => {
    wasmReady = undefined;
    throw error;
  });
  return wasmReady;
}

/**
 * The codec instances hold mutable WASM state, so decode → resize → encode runs
 * one call at a time. Concurrent callers queue instead of interleaving buffers.
 */
let pipelineTail: Promise<unknown> = Promise.resolve();

function serialise<T>(work: () => Promise<T>): Promise<T> {
  const run = pipelineTail.then(work, work);
  pipelineTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const JPEG_PROFILES = {
  ui: { quality: 90, chroma_subsample: 1, auto_subsample: false, optimize_coding: true },
  photo: { quality: 80, chroma_subsample: 2, auto_subsample: false, optimize_coding: true },
} as const;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

interface Encoded {
  bytes: Uint8Array;
  mediaType: string;
}

async function resizeAndEncode(
  bytes: Uint8Array,
  format: "png" | "jpeg",
  target: { width: number; height: number },
  profile: "ui" | "photo",
): Promise<Encoded> {
  await ensureWasm();
  const source = toArrayBuffer(bytes);
  const decoded =
    format === "png"
      ? await decodePng(source)
      : await decodeJpeg(source, { preserveOrientation: true });
  const resized = await resize(decoded, {
    width: target.width,
    height: target.height,
    method: "lanczos3",
    fitMethod: "stretch",
    premultiply: true,
    linearRGB: true,
  });
  if (format === "png") {
    return { bytes: new Uint8Array(await optimisePng(resized, { level: 2 })), mediaType: "image/png" };
  }
  return {
    bytes: new Uint8Array(
      await encodeJpeg(resized, {
        ...JPEG_PROFILES[profile],
        // Pin the full option set the codec reads, rather than its defaults.
        baseline: false,
        progressive: false,
      }),
    ),
    mediaType: "image/jpeg",
  };
}

export async function prepareImage(
  bytes: Uint8Array,
  mediaType: string,
  options: PrepareImageOptions,
): Promise<PreparedImage> {
  const source = inspectImage(bytes);
  const format = source.format;
  const displayed = displayedDimensions(source);
  const passthrough = (reason: NonNullable<PreparedImage["reason"]>, disclosure: string): PreparedImage => ({
    bytes,
    mediaType,
    changed: false,
    reason,
    disclosure,
    width: displayed.width ?? 0,
    height: displayed.height ?? 0,
    source,
  });

  if (bytes.length === 0) {
    return passthrough("empty", "image kept byte-identical: zero-byte input");
  }
  if (format !== "png" && format !== "jpeg") {
    return passthrough(
      "unsupported-format",
      `image kept byte-identical: ${source.format} is outside the pinned PNG/JPEG support set`,
    );
  }
  if (source.animated) {
    return passthrough(
      "animated",
      "image kept byte-identical: animated input is not resized (a first frame would drop the rest)",
    );
  }
  if (source.width === null || source.height === null || source.width === 0 || source.height === 0) {
    return passthrough(
      "unknown-geometry",
      `image kept byte-identical: dimensions could not be read (${source.note ?? "no header"})`,
    );
  }
  const pixels = source.width * source.height;
  if (pixels > MAX_PIXELS) {
    return passthrough(
      "too-large",
      `image kept byte-identical: ${source.width}x${source.height} = ${pixels} px exceeds the ${MAX_PIXELS} px decode guard`,
    );
  }
  const structural = validateStructure(bytes, format);
  if (structural !== null) {
    return passthrough("malformed", `image kept byte-identical: container validation failed (${structural})`);
  }

  // Displayed geometry: EXIF orientation 5-8 rotates a quarter turn, so the
  // width and height the viewer shows are the stored ones swapped.
  const shownWidth = displayed.width!;
  const shownHeight = displayed.height!;
  const maxLongEdge = Number.isFinite(options.maxLongEdge) ? Math.max(1, options.maxLongEdge) : 1;
  const pixelsPerToken =
    options.pixelsPerToken !== undefined && options.pixelsPerToken > 0
      ? options.pixelsPerToken
      : DEFAULT_PIXELS_PER_TOKEN;
  const tokenBudget =
    options.tokenCap !== undefined && Number.isFinite(options.tokenCap)
      ? Math.max(1, Math.floor(options.tokenCap))
      : DEFAULT_TOKEN_CAP;
  const target = targetSize(shownWidth, shownHeight, maxLongEdge, tokenBudget, pixelsPerToken);

  if (target.width === shownWidth && target.height === shownHeight) {
    return {
      bytes,
      mediaType,
      changed: false,
      reason: "known-fit",
      disclosure: "image already within the target edge and pixel budget; original bytes kept",
      width: shownWidth,
      height: shownHeight,
      source,
    };
  }

  const profile = options.profile === "photo" ? "photo" : "ui";
  try {
    const encoded = await serialise(() => resizeAndEncode(bytes, format, target, profile));
    return {
      bytes: encoded.bytes,
      mediaType: encoded.mediaType,
      changed: true,
      width: target.width,
      height: target.height,
      source,
    };
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return passthrough(
      "decode-failed",
      `image kept byte-identical after the codec threw: ${message.slice(0, 200)}`,
    );
  }
}
