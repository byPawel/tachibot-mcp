/**
 * Trace bus — live events for the browser trace view (tool calls, model calls,
 * nextThought steps). Off unless TACHIBOT_TRACE_UI=1; when off every helper is
 * a pass-through, so the hot path pays nothing.
 *
 * Spans nest via AsyncLocalStorage: a model call made inside a tool's execute()
 * gets that tool span as its parent, so the page can draw a tree.
 *
 * Events never touch stdout (stdout is the MCP stdio transport).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { isProviderFailure } from './provider-failure.js';

export type SpanKind = 'tool' | 'model';

export interface TraceEvent {
  type: 'span.start' | 'span.end' | 'thought' | 'usage' | 'swap';
  id: string;
  parentId?: string;
  kind?: SpanKind;
  name: string;
  ts: number;
  /** span.start: what went in (truncated) */
  input?: string;
  /** span.end: what came out (truncated) */
  output?: string;
  ms?: number;
  error?: string;
  /** span.end on a model span: model that actually answered when a fallback fired */
  degradedTo?: string;
  /** swap: the id actually sent after a runtime model/transport swap, why, and which attempt it was */
  sentModel?: string;
  reason?: string;
  attempt?: number;
  /** thought */
  thoughtNumber?: number;
  model?: string;
  /** usage: tokens the current model call spent (as the provider reported them) */
  tokensIn?: number;
  tokensOut?: number;
  tokensReasoning?: number;
}

const PREVIEW_CHARS = 4000;
const BUFFER_SIZE = 1000;

const context = new AsyncLocalStorage<string>();
const listeners = new Set<(e: TraceEvent) => void>();
const buffer: TraceEvent[] = [];
let seq = 0;
let onFirstEvent: (() => void) | undefined;

export function isTraceEnabled(): boolean {
  const v = process.env.TACHIBOT_TRACE_UI?.toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/** Hook run once, before the first event is emitted (the server uses it to start lazily). */
export function setTraceStartHook(fn: (() => void) | undefined): void {
  onFirstEvent = fn;
}

export function subscribeTrace(fn: (e: TraceEvent) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Events emitted so far (bounded) — replayed to a page that connects late. */
export function getTraceBuffer(): readonly TraceEvent[] {
  return buffer;
}

export function resetTrace(): void {
  buffer.length = 0;
  listeners.clear();
  seq = 0;
  onFirstEvent = undefined;
}

export function preview(value: unknown): string {
  let s: string;
  if (typeof value === 'string') s = value;
  else {
    try {
      s = JSON.stringify(value, null, 2) ?? String(value);
    } catch {
      s = String(value);
    }
  }
  return s.length > PREVIEW_CHARS ? `${s.slice(0, PREVIEW_CHARS)}… [+${s.length - PREVIEW_CHARS} chars]` : s;
}

/** Text of the last message in a chat-messages array (the prompt worth showing). */
export function lastMessageText(messages: Array<{ content: string }> | undefined): string {
  return messages?.length ? String(messages[messages.length - 1].content ?? '') : '';
}

/** Reads `answered by Y` out of a `[degraded: …; answered by Y]` banner (fallback-policy.ts). */
export function parseDegradedTo(text: unknown): string | undefined {
  if (typeof text !== 'string' || !text.startsWith('[degraded:')) return undefined;
  return /answered by ([^\]\s]+)\]/.exec(text)?.[1];
}

function emit(e: TraceEvent): void {
  if (onFirstEvent) {
    const hook = onFirstEvent;
    onFirstEvent = undefined;
    try {
      hook();
    } catch {
      // trace view is best-effort — never break a tool call
    }
  }
  buffer.push(e);
  if (buffer.length > BUFFER_SIZE) buffer.shift();
  for (const fn of listeners) {
    try {
      fn(e);
    } catch {
      // a broken subscriber must not affect the call being traced
    }
  }
}

function resultText(result: unknown): unknown {
  // MCP tool results are often { type: 'text', text } or { content: [...] }
  if (result && typeof result === 'object') {
    const r = result as { text?: unknown; content?: unknown };
    if (typeof r.text === 'string') return r.text;
    if (Array.isArray(r.content)) return r.content.map((c: { text?: string }) => c?.text ?? '').join('');
  }
  return result;
}

// ---------------------------------------------------------------------------
// Answering models of one tool call. Always on (independent of TACHIBOT_TRACE_UI): the tool
// result names the models that really answered, after auto selection and fallbacks.
// ---------------------------------------------------------------------------
const answering = new AsyncLocalStorage<Set<string>>();

/** Run one tool call and collect, in order, the ids of the models that answered inside it. */
export async function collectAnsweringModels<T>(fn: () => Promise<T>): Promise<{ result: T; models: string[] }> {
  const set = new Set<string>();
  const result = await answering.run(set, fn);
  return { result, models: [...set] };
}

/** Note that `modelId` answered in the tool call in progress. No-op outside one. */
export function recordAnsweringModel(modelId: string | undefined): void {
  if (modelId && /^[A-Za-z0-9._:\/~-]{1,100}$/.test(modelId)) answering.getStore()?.add(modelId);
}

/** The stable last line of a tool result: `[models: a, b]`. Empty when no model call was seen. */
export function answeringModelsLine(models: readonly string[]): string {
  return models.length ? `[models: ${models.join(", ")}]` : "";
}

/** A model span's answer: the model a degraded banner names, else the span's own model; none on failure. */
function noteModelSpan(name: string, out: unknown): void {
  if (typeof out !== 'string' || out.trim().length === 0 || isProviderFailure(out)) return;
  recordAnsweringModel(parseDegradedTo(out) ?? name.slice(name.indexOf(':') + 1));
}

/** Run fn as a traced span. Disabled → plain call (answering models are still collected). */
export async function traceSpan<T>(kind: SpanKind, name: string, input: unknown, fn: () => Promise<T>): Promise<T> {
  if (!isTraceEnabled()) {
    const result = await fn();
    if (kind === 'model') noteModelSpan(name, result);
    return result;
  }

  const id = `s${++seq}`;
  const parentId = context.getStore();
  const start = Date.now();
  emit({ type: 'span.start', id, parentId, kind, name, ts: start, input: preview(input) });

  try {
    const result = await context.run(id, fn);
    const out = resultText(result);
    if (kind === 'model') noteModelSpan(name, out);
    emit({
      type: 'span.end', id, parentId, kind, name, ts: Date.now(), ms: Date.now() - start,
      output: preview(out),
      degradedTo: kind === 'model' ? parseDegradedTo(out) : undefined,
    });
    return result;
  } catch (err) {
    emit({
      type: 'span.end', id, parentId, kind, name, ts: Date.now(), ms: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * Token usage of the model call in progress, attached to its span. Reads the common
 * shapes (OpenAI chat/Responses, OpenRouter, xAI, Gemini usageMetadata). No-op when off.
 */
export function traceUsage(usage: unknown): void {
  if (!isTraceEnabled() || !usage || typeof usage !== 'object') return;
  const u = usage as Record<string, any>;
  const num = (...v: unknown[]) => v.find((x): x is number => typeof x === 'number');
  const tokensIn = num(u.prompt_tokens, u.input_tokens, u.promptTokenCount);
  const tokensOut = num(u.completion_tokens, u.output_tokens, u.candidatesTokenCount);
  const tokensReasoning = num(u.completion_tokens_details?.reasoning_tokens, u.output_tokens_details?.reasoning_tokens, u.thoughtsTokenCount);
  if (tokensIn === undefined && tokensOut === undefined) return;
  emit({ type: 'usage', id: `u${++seq}`, parentId: context.getStore(), name: 'usage', ts: Date.now(), tokensIn, tokensOut, tokensReasoning });
}

/** A nextThought step, attached to whatever span is current (normally the nextThought tool). */
export function traceThought(thoughtNumber: number, content: string, model?: string, modelResponse?: string): void {
  if (!isTraceEnabled()) return;
  emit({
    type: 'thought', id: `t${++seq}`, parentId: context.getStore(), name: `thought ${thoughtNumber}`,
    ts: Date.now(), thoughtNumber, model, input: preview(content),
    output: modelResponse === undefined ? undefined : preview(modelResponse),
  });
}

/**
 * A runtime model or transport swap (pin hop, judge escalation, gateway -> direct):
 * `{ sentModel, reason, attempt }` attached to whatever span is current. No-op when off.
 */
export function traceSwap(sentModel: string, reason: string, attempt: number): void {
  if (!isTraceEnabled()) return;
  emit({
    type: 'swap', id: `w${++seq}`, parentId: context.getStore(), name: `swap -> ${sentModel}`,
    ts: Date.now(), sentModel, reason: preview(reason), attempt,
  });
}
