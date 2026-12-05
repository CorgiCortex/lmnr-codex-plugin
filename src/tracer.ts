import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  trace,
  type Attributes,
  type AttributeValue,
  type Context,
  type Span,
  type SpanContext,
} from "@opentelemetry/api";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import { Resource } from "@opentelemetry/resources";
import { BasicTracerProvider, type ReadableSpan, type SpanProcessor } from "@opentelemetry/sdk-trace-base";
import * as crypto from "node:crypto";
import { EXPORT_TIMEOUT_S, type LaminarConfig } from "./config.js";
import { debug, info } from "./logger.js";
import type { Json } from "./types.js";
import { jsonDumps } from "./util.js";

// Laminar span-attribute keys.
export const SPAN_TYPE_ATTR = "lmnr.span.type";
export const SPAN_INPUT_ATTR = "lmnr.span.input";
export const SPAN_OUTPUT_ATTR = "lmnr.span.output";
export const ASSOC_PREFIX = "lmnr.association.properties";

function normalizeTraceId(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const id = value.trim().replace(/-/g, "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(id) && !/^0+$/.test(id) ? id : null;
}

function normalizeSpanId(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const id = value.trim().replace(/-/g, "").toLowerCase();
  const spanId = id.length === 32 ? id.slice(16) : id;
  return /^[0-9a-f]{16}$/.test(spanId) && !/^0+$/.test(spanId) ? spanId : null;
}

function parseParentSpanContext(raw: string): SpanContext | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const traceId = normalizeTraceId(record.traceId ?? record.trace_id);
  const spanId = normalizeSpanId(record.spanId ?? record.span_id);
  if (traceId === null || spanId === null) {
    return null;
  }
  return {
    traceId,
    spanId,
    isRemote: true,
    traceFlags: typeof record.traceFlags === "number" ? record.traceFlags : TraceFlags.SAMPLED,
  };
}

function parentContextFromEnv(): Context {
  const raw = process.env.LMNR_SPAN_CONTEXT?.trim();
  if (!raw) {
    return ROOT_CONTEXT;
  }
  const spanContext = parseParentSpanContext(raw);
  if (spanContext === null) {
    debug("Ignoring invalid LMNR_SPAN_CONTEXT");
    return ROOT_CONTEXT;
  }
  debug("Using LMNR_SPAN_CONTEXT as Codex trace parent");
  return trace.setSpanContext(ROOT_CONTEXT, spanContext);
}

/** Convert loosely-typed attributes to OTel attributes, dropping unsupported values. */
function toOtelAttributes(attrs: Record<string, Json>): Attributes {
  const out: Attributes = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined) {
      continue;
    }
    if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
      out[key] = value;
      continue;
    }
    if (Array.isArray(value)) {
      // We only emit primitive arrays (e.g. string tags); drop null holes.
      const arr = value.filter((x) => x !== null && x !== undefined);
      out[key] = arr as AttributeValue;
      continue;
    }
    // Objects and other types are unsupported as attribute values — drop them.
  }
  return out;
}

/** Collects finished spans in memory for export in size-bounded batches. */
class CollectingSpanProcessor implements SpanProcessor {
  readonly spans: ReadableSpan[] = [];
  onStart(): void {}
  onEnd(span: ReadableSpan): void {
    this.spans.push(span);
  }
  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/** Owns the OTel provider + a collecting processor and mints spans. */
export class TraceEmitter {
  readonly config: LaminarConfig;
  private readonly processor: CollectingSpanProcessor;
  private readonly tracer;
  private readonly rootParentContext: Context;

  constructor(config: LaminarConfig) {
    this.config = config;
    this.processor = new CollectingSpanProcessor();
    this.rootParentContext = parentContextFromEnv();
    const provider = new BasicTracerProvider({
      resource: new Resource({
        "service.name": "codex",
        "telemetry.sdk.language": "nodejs",
        "telemetry.sdk.name": "lmnr-codex-plugin",
      }),
      spanProcessors: [this.processor],
    });
    this.tracer = provider.getTracer("lmnr.codex");
  }

  get spans(): ReadableSpan[] {
    return this.processor.spans;
  }

  /** Remove and return the finished spans collected so far. */
  takeSpans(): ReadableSpan[] {
    return this.processor.spans.splice(0);
  }

  startSpan(name: string, startTime: Date, attributes: Record<string, Json>, parent: SpanHandle | null): SpanHandle {
    const parentCtx = parent ? parent.context : this.rootParentContext;
    const span = this.tracer.startSpan(
      name,
      { kind: SpanKind.INTERNAL, startTime, attributes: toOtelAttributes(attributes) },
      parentCtx
    );
    span.setStatus({ code: SpanStatusCode.OK });
    return new SpanHandle(name, span, startTime, attributes);
  }
}

// Laminar app-server's default HTTP body limit is 5 MiB (HTTP_PAYLOAD_LIMIT =
// 5_242_880 in v0.3.1). Each span's attribute content is capped below it so a
// span sent alone always fits, and one huge span cannot block a session.
export const SPAN_BYTE_LIMIT = 4 * 1024 * 1024;

/** Size of a string attribute as it appears in the OTLP JSON body (escaped). */
function jsonBytes(s: string): number {
  return Buffer.byteLength(JSON.stringify(s), "utf-8");
}

function truncationMarker(original: string): string {
  return (
    `\n…[lmnr-codex-plugin: truncated, span exceeded ${SPAN_BYTE_LIMIT} bytes; ` +
    `original ${original.length} chars, sha256 ${crypto.createHash("sha256").update(original, "utf-8").digest("hex")}]`
  );
}

/** Longest prefix of `s` whose escaped JSON size is at most `maxBytes`. */
function prefixWithinBytes(s: string, maxBytes: number): string {
  const size = jsonBytes(s);
  let keep = Math.floor((s.length * Math.max(0, maxBytes)) / size);
  while (keep > 0 && jsonBytes(s.slice(0, keep)) > maxBytes) {
    keep = Math.floor(keep * 0.9);
  }
  return s.slice(0, keep);
}

/** The longest string inside a parsed JSON value, with the slot holding it. */
function longestString(value: Json): { holder: Json; key: string | number; text: string } | null {
  let best: { holder: Json; key: string | number; text: string } | null = null;
  const visit = (holder: Json) => {
    for (const [k, v] of Object.entries(holder)) {
      const key = Array.isArray(holder) ? Number(k) : k;
      if (typeof v === "string") {
        if (best === null || v.length > best.text.length) {
          best = { holder, key, text: v };
        }
      } else if (typeof v === "object" && v !== null) {
        visit(v);
      }
    }
  };
  visit(value);
  return best;
}

/**
 * Shrink one attribute value to at most `budget` serialized bytes. JSON values
 * (message lists, tool outputs) stay valid JSON: the longest strings inside are
 * cut, each ending with a marker naming its original length and sha256.
 */
function capValue(value: string, budget: number): string {
  let parsed: Json = null;
  try {
    parsed = JSON.parse(value);
  } catch {
    // Plain text.
  }
  if (typeof parsed !== "object" || parsed === null) {
    const marker = truncationMarker(value);
    return prefixWithinBytes(value, budget - jsonBytes(marker)) + marker;
  }
  for (;;) {
    const text = JSON.stringify(parsed);
    const over = jsonBytes(text) - budget;
    const longest = longestString(parsed);
    if (over <= 0 || longest === null || longest.text.length === 0) {
      return text;
    }
    const marker = truncationMarker(longest.text);
    const cut = prefixWithinBytes(longest.text, jsonBytes(longest.text) - over - jsonBytes(marker)) + marker;
    if (cut.length >= longest.text.length) {
      // Only many small strings left (pathological): cut the text itself.
      return prefixWithinBytes(text, budget - jsonBytes(marker)) + marker;
    }
    longest.holder[longest.key] = cut;
  }
}

/**
 * Shrink the largest string attributes until their total serialized size fits
 * SPAN_BYTE_LIMIT. Returns only the replaced attributes.
 */
export function capSpanAttributes(spanName: string, attributes: Record<string, Json>): Record<string, string> {
  const sizes = new Map<string, number>();
  let total = 0;
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === "string") {
      const n = jsonBytes(value) + key.length;
      sizes.set(key, n);
      total += n;
    }
  }
  const replaced: Record<string, string> = {};
  if (total <= SPAN_BYTE_LIMIT) {
    return replaced;
  }
  for (const key of [...sizes.keys()].sort((a, b) => sizes.get(b)! - sizes.get(a)!)) {
    if (total <= SPAN_BYTE_LIMIT) {
      break;
    }
    const size = sizes.get(key)!;
    const capped = capValue(attributes[key] as string, size - key.length - (total - SPAN_BYTE_LIMIT));
    replaced[key] = capped;
    total += jsonBytes(capped) + key.length - size;
  }
  info(`Span "${spanName}" exceeded ${SPAN_BYTE_LIMIT} bytes; truncated ${Object.keys(replaced).join(", ")}`);
  return replaced;
}

/** A mutable span under construction; end() finalizes it into the emitter. */
export class SpanHandle {
  readonly context: Context;
  private readonly name: string;
  private readonly span: Span;
  private readonly startTime: Date;
  private readonly attributes: Record<string, Json>;
  private ended = false;

  constructor(name: string, span: Span, startTime: Date, attributes: Record<string, Json>) {
    this.name = name;
    this.span = span;
    this.startTime = startTime;
    this.attributes = { ...attributes };
    this.context = trace.setSpan(ROOT_CONTEXT, span);
  }

  get traceId(): string {
    return this.span.spanContext().traceId;
  }

  get spanId(): string {
    return this.span.spanContext().spanId;
  }

  setAttributes(attributes: Record<string, Json>): void {
    Object.assign(this.attributes, attributes);
    this.span.setAttributes(toOtelAttributes(attributes));
  }

  end(endTime: Date | null): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.span.setAttributes(capSpanAttributes(this.name, this.attributes));
    let end = endTime ?? this.startTime;
    if (end.getTime() < this.startTime.getTime()) {
      end = this.startTime;
    }
    this.span.end(end);
  }
}

export interface StartSpanArgs {
  name: string;
  parent: SpanHandle | null;
  startTime: Date | null;
  spanType?: string;
  inputValue?: Json;
  attributes?: Record<string, Json>;
}

/** Mint a span with the Laminar span-type + optional JSON input attribute. */
export function startSpan(emitter: TraceEmitter, args: StartSpanArgs): SpanHandle {
  const attrs: Record<string, Json> = { [SPAN_TYPE_ATTR]: args.spanType ?? "DEFAULT" };
  if (args.inputValue !== undefined && args.inputValue !== null) {
    attrs[SPAN_INPUT_ATTR] = jsonDumps(args.inputValue);
  }
  if (args.attributes) {
    Object.assign(attrs, args.attributes);
  }
  return emitter.startSpan(args.name, args.startTime ?? new Date(), attrs, args.parent);
}

// Leave headroom below the self-hosted app-server's default 5 MiB limit.
const EXPORT_BATCH_BYTES = 1024 * 1024;
// Bounded in-run retries for a failed batch (network blip, server restart).
const EXPORT_RETRY_DELAYS_MS = [500, 2000];

function serializedBytes(spans: ReadableSpan[]): number {
  const bytes = JsonTraceSerializer.serializeRequest(spans);
  if (bytes === undefined) {
    throw new Error("Could not serialize OTLP spans");
  }
  return bytes.byteLength;
}

/**
 * Split one trace's spans into requests of at most EXPORT_BATCH_BYTES (a span
 * larger than that, at most SPAN_BYTE_LIMIT, goes alone). Root spans come
 * first so a trace is never stored with children but no root.
 */
function* exportBatches(spans: ReadableSpan[]): Generator<ReadableSpan[]> {
  const ids = new Set(spans.map((s) => s.spanContext().spanId));
  const isRoot = (s: ReadableSpan) => !s.parentSpanId || !ids.has(s.parentSpanId);
  let batch: ReadableSpan[] = [];
  let batchBytes = 0;
  for (const span of [...spans.filter(isRoot), ...spans.filter((s) => !isRoot(s))]) {
    const bytes = serializedBytes([span]);
    if (batch.length > 0 && batchBytes + bytes > EXPORT_BATCH_BYTES) {
      yield batch;
      batch = [];
      batchBytes = 0;
    }
    batch.push(span);
    batchBytes += bytes;
  }
  if (batch.length > 0) {
    yield batch;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * One request with a hard timeout so a hung connection can't stall Codex.
 * A request that times out may still land; the turn is then re-sent
 * (at-least-once).
 */
async function exportBatch(exporter: OTLPTraceExporter, batch: ReadableSpan[]): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ExportResult>((resolve) => {
    timer = setTimeout(
      () => resolve({ code: ExportResultCode.FAILED, error: new Error("export timed out") }),
      Math.round((EXPORT_TIMEOUT_S + 1) * 1000)
    );
  });
  try {
    const result = await Promise.race([
      new Promise<ExportResult>((resolve) => exporter.export(batch, resolve)),
      timeout,
    ]);
    if (result.code !== ExportResultCode.SUCCESS) {
      info(`OTLP export failed (${batch.length} span(s)): ${result.error ?? "unknown error"}`);
      return false;
    }
    debug(`OTLP export: ${batch.length} span(s)`);
    return true;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Export one trace's spans; true only after every batch succeeds. Each batch
 * has its own timeout, so a large turn can take as long as it needs. A failed
 * batch is retried (at most EXPORT_RETRY_DELAYS_MS.length times) only while the
 * run's deadline has not passed.
 */
export async function exportSpans(config: LaminarConfig, spans: ReadableSpan[], deadline: number): Promise<boolean> {
  if (spans.length === 0) {
    return true;
  }
  const exporter = new OTLPTraceExporter({
    url: `${config.baseUrl}/v1/traces`,
    headers: { Authorization: `Bearer ${config.apiKey}` },
    timeoutMillis: Math.round(EXPORT_TIMEOUT_S * 1000),
  });
  try {
    for (const batch of exportBatches(spans)) {
      let ok = await exportBatch(exporter, batch);
      for (const delayMs of EXPORT_RETRY_DELAYS_MS) {
        if (ok || Date.now() + delayMs >= deadline) {
          break;
        }
        await sleep(delayMs);
        ok = await exportBatch(exporter, batch);
      }
      if (!ok) {
        return false;
      }
    }
    return true;
  } catch (e) {
    info(`OTLP export failed: ${e}`);
    return false;
  } finally {
    try {
      await exporter.shutdown();
    } catch {
      // Ignore shutdown errors.
    }
  }
}
