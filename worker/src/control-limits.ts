import { ControlError } from "./control-headers.ts";
import { CONTROL_LIMITS, readControl } from "./control-reader.ts";
import { QUERY_LIMITS } from "./control-routing.ts";
import { VALIDATION_LIMITS } from "./control-validation.ts";

export const LIMITS = Object.freeze({
  ...VALIDATION_LIMITS,
  ...QUERY_LIMITS,
  controlBytes: CONTROL_LIMITS.bytes,
  controlTimeoutMs: CONTROL_LIMITS.milliseconds,
  encodedMetadataBytes: 4_096,
  metadataJsonBytes: 3_072,
  customEntries: 128,
  customKeyBytes: 128,
  customValueBytes: 2_048,
  customBytes: 8_192,
  httpBytes: 8_192,
  listObjects: 1_000,
});

export class InputError extends Error {
  status: number;

  constructor(status = 400) {
    super("Invalid request");
    this.status = status;
  }
}

export function boundedString(value: unknown, maxBytes: number, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0) || value.length > maxBytes) {
    throw new InputError();
  }
  if (new TextEncoder().encode(value).byteLength > maxBytes) throw new InputError();
  return value;
}

export function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new InputError();
  return value as Record<string, unknown>;
}

/** The reviewed bounded reader, then a stricter decode than Request.json(): invalid UTF-8 is rejected. */
export async function readControlJson(
  request: Request,
  limits: { controlBytes: number; controlTimeoutMs: number } = LIMITS,
): Promise<Record<string, unknown>> {
  try {
    const bytes = await readControl(request, { bytes: limits.controlBytes, milliseconds: limits.controlTimeoutMs });
    return record(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)));
  } catch (error) {
    throw new InputError(error instanceof ControlError ? error.status : 400);
  }
}

export function queryFor(requestUrl: string): URLSearchParams {
  const start = requestUrl.indexOf("?");
  const query = start < 0 ? "" : requestUrl.slice(start + 1).split("#", 1)[0];
  boundedString(query, LIMITS.queryBytes, true);
  try {
    decodeURIComponent(query.replace(/\+/g, " "));
  } catch {
    throw new InputError();
  }
  return new URLSearchParams(query);
}

/** Reject repeats on scalar fields; include is the sole repeated-name client contract. */
export function queryValue(query: URLSearchParams, name: string): string | null {
  const values = query.getAll(name);
  if (values.length > 1) throw new InputError();
  return values[0] ?? null;
}

export function decodeBase64(value: unknown, encodedBytes: number, decodedBytes: number): string {
  const encoded = boundedString(value, encodedBytes, true);
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    throw new InputError();
  }
  if (binary.length > decodedBytes) throw new InputError();
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
  } catch {
    throw new InputError();
  }
}

export function decodeKey(value: unknown, allowEmpty = false): string {
  const key = decodeBase64(value, LIMITS.encodedKeyBytes, LIMITS.keyBytes);
  if (!allowEmpty && key.length === 0) throw new InputError();
  return key;
}

export function partNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > LIMITS.parts) {
    throw new InputError();
  }
  return value;
}

export function completionParts(value: unknown, maximum = LIMITS.parts): R2UploadedPart[] {
  // The count guard precedes every index, iterator or item property read.
  if (!Array.isArray(value) || value.length < 1 || value.length > maximum) throw new InputError();
  const parts: R2UploadedPart[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = record(value[i]);
    parts.push({ etag: boundedString(item.etag, LIMITS.etagBytes), partNumber: partNumber(item.partNumber) });
  }
  return parts;
}

function ownKeys(value: Record<string, unknown>, maximum: number): string[] {
  const keys: string[] = [];
  // Avoid Object.entries/keys, which materialize an unbounded collection before checking it.
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    if (keys.length === maximum) throw new InputError();
    keys.push(key);
  }
  return keys;
}

export function customMetadata(value: unknown, maximum = LIMITS.customEntries): Record<string, string> {
  const input = record(value);
  const keys = ownKeys(input, maximum);
  const result: Record<string, string> = Object.create(null);
  let bytes = 0;
  for (const key of keys) {
    boundedString(key, LIMITS.customKeyBytes);
    const item = input[key];
    // R2 dictionary scalar conversions are explicit. Nested objects/arrays never stringify.
    if (item !== null && typeof item !== "string" && typeof item !== "boolean" && !(typeof item === "number" && Number.isFinite(item))) {
      throw new InputError();
    }
    const text = boundedString(String(item), LIMITS.customValueBytes, true);
    bytes += new TextEncoder().encode(key).byteLength + new TextEncoder().encode(text).byteLength;
    if (bytes > LIMITS.customBytes) throw new InputError();
    result[key] = text;
  }
  return result;
}

const HTTP_FIELDS = Object.freeze({
  contentType: 1_024,
  contentLanguage: 256,
  contentDisposition: 2_048,
  contentEncoding: 256,
  cacheControl: 2_048,
  cacheExpiry: 64,
});

export function httpMetadata(value: unknown): R2HTTPMetadata {
  const input = record(value);
  const keys = ownKeys(input, 6);
  const result: R2HTTPMetadata = {};
  let bytes = 0;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(HTTP_FIELDS, key)) throw new InputError();
    const name = key as keyof typeof HTTP_FIELDS;
    const item = input[name];
    if (name === "cacheExpiry") {
      // JSON Date.toJSON() emits ISO text; native Date values are supported by direct fixtures.
      if (item instanceof Date && !Number.isFinite(item.getTime())) throw new InputError();
      const text = item instanceof Date ? item.toISOString() : boundedString(item, HTTP_FIELDS.cacheExpiry);
      const date = new Date(text);
      if (!Number.isFinite(date.getTime())) throw new InputError();
      result.cacheExpiry = date;
      bytes += text.length;
    } else {
      const text = boundedString(item, HTTP_FIELDS[name], true);
      if (/[\r\n\0]/.test(text)) throw new InputError();
      result[name] = text;
      bytes += new TextEncoder().encode(text).byteLength;
    }
    bytes += key.length;
    if (bytes > LIMITS.httpBytes) throw new InputError();
  }
  return result;
}

