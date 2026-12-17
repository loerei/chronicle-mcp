import zlib from "node:zlib";

export class PayloadCodecError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PayloadCodecError";
  }
}

export const RAW_PAYLOAD_PREFIX = 0x00;
export const ZSTD_PAYLOAD_PREFIX = 0x01;
export const ZSTD_COMPRESSION_THRESHOLD_BYTES = 128;
export const DEFAULT_MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MiB

export interface DecodePayloadOptions {
  maxDecompressedBytes?: number;
}

export function encodePayload(value: string | null | undefined): Buffer | null {
  if (value === null || value === undefined || value.length === 0) {
    return null;
  }

  const raw = Buffer.from(value, "utf8");
  if (raw.byteLength <= ZSTD_COMPRESSION_THRESHOLD_BYTES) {
    const out = Buffer.allocUnsafe(1 + raw.byteLength);
    out[0] = RAW_PAYLOAD_PREFIX;
    raw.copy(out, 1);
    return out;
  }

  const compressed = zlib.zstdCompressSync(raw);
  const out = Buffer.allocUnsafe(1 + compressed.byteLength);
  out[0] = ZSTD_PAYLOAD_PREFIX;
  compressed.copy(out, 1);
  return out;
}

export function decodePayload(
  buf: Uint8Array | Buffer | null | undefined,
  options?: DecodePayloadOptions,
): string | null {
  if (buf === null || buf === undefined) return null;
  const maxBytes = options?.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`maxDecompressedBytes must be a positive safe integer, got: ${String(maxBytes)}`);
  }
  if (buf.byteLength === 0) {
    throw new PayloadCodecError("Invalid step payload framing: empty buffer");
  }
  const prefix = buf[0];
  if (prefix === RAW_PAYLOAD_PREFIX) {
    if (buf.byteLength - 1 > maxBytes) {
      throw new RangeError(`Raw step payload exceeds maxDecompressedBytes (${maxBytes})`);
    }
    return Buffer.from(buf.buffer, buf.byteOffset + 1, buf.byteLength - 1).toString("utf8");
  }
  if (prefix === ZSTD_PAYLOAD_PREFIX) {
    return zlib.zstdDecompressSync(buf.subarray(1), { maxOutputLength: maxBytes }).toString("utf8");
  }
  throw new PayloadCodecError(`Unknown step payload framing prefix: 0x${prefix.toString(16)}`);
}
