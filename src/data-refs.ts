import * as crypto from "node:crypto";
import type { Json } from "./types.js";

// Inline base64 data URLs (screenshots, PDFs, ...) are never exported: they are
// replaced by a reference that locates the original bytes in the rollout file,
// which stays on disk. This also keeps single spans far below the server's
// request size limit.
const DATA_URL = /data:([A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+)((?:;[A-Za-z0-9.+=-]+)*);base64,([A-Za-z0-9+/]+=*)/g;

export interface DataRef {
  type: "image_ref" | "data_ref";
  sha256: string;
  mime: string;
  bytes: number;
  source: string;
}

function dataRef(mime: string, base64: string, source: string): DataRef {
  const bytes = Buffer.from(base64, "base64");
  return {
    type: mime.startsWith("image/") ? "image_ref" : "data_ref",
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    mime,
    bytes: bytes.length,
    source,
  };
}

/**
 * A value that is exactly one data URL becomes the DataRef object. Inside
 * longer text (which may itself be JSON, e.g. function_call.arguments) it
 * becomes a quote-free `[image_ref sha256=… mime=… bytes=… source=…]` marker.
 */
function replaceInString(s: string, source: string): Json {
  let whole: DataRef | null = null;
  const replaced = s.replace(DATA_URL, (match: string, mime: string, _params: string, base64: string) => {
    const ref = dataRef(mime, base64, source);
    if (match.length === s.length) {
      whole = ref;
    }
    return `[${ref.type} sha256=${ref.sha256} mime=${ref.mime} bytes=${ref.bytes} source=${ref.source}]`;
  });
  return whole ?? replaced;
}

function replaceDataUrls(value: Json, source: string): Json {
  if (typeof value === "string") {
    return value.includes("base64,") ? replaceInString(value, source) : value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => replaceDataUrls(v, source));
  }
  if (typeof value === "object" && value !== null) {
    // A Responses API image item collapses into the reference itself.
    if (value.type === "input_image" && typeof value.image_url === "string") {
      const ref = replaceDataUrls(value.image_url, source);
      if (typeof ref === "object" && ref !== null) {
        return ref;
      }
    }
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = replaceDataUrls(v, source);
    }
    return out;
  }
  return value;
}

/**
 * Parse one rollout line, replacing every base64 data URL with a DataRef whose
 * `source` is `<rollout file name>#L<line number>`.
 */
export function parseRolloutLine(line: string, fileName: string, lineNo: number): Json {
  const row = JSON.parse(line);
  return line.includes("base64,") ? replaceDataUrls(row, `${fileName}#L${lineNo}`) : row;
}
