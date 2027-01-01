interface Env {
  NVIDIA_API_KEY: string;
  // Comma-separated "label:key" pairs, e.g. "opencode:sk-proxy-xxx,laptop:sk-proxy-yyy".
  // A bare key without a label is named "default".
  PROXY_API_KEY: string;
  DASHBOARD_TOKEN: string;
  NVIDIA_BASE_URL?: string;
  DB: D1Database;
  LIVE_FEED: DurableObjectNamespace<LiveFeed>;
}

/** Broadcasts proxy activity to connected dashboards. Hibernated when idle. */
export class LiveFeed implements DurableObject {
  constructor(private ctx: DurableObjectState) {}

  async fetch(_req: Request): Promise<Response> {
    // Don't gate on the Upgrade header: it is absent for HTTP/2 extended-CONNECT
    // WebSockets. WebSocketPair itself throws for non-upgrade requests.
    let pair: WebSocketPair;
    try {
      pair = new WebSocketPair();
    } catch {
      return new Response("expected websocket", { status: 426 });
    }
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async push(event: unknown): Promise<void> {
    const msg = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(msg); } catch { /* socket closing */ }
    }
  }
}

function pushLive(env: Env, ctx: ExecutionContext, event: Record<string, unknown>): void {
  try {
    ctx.waitUntil(env.LIVE_FEED.get(env.LIVE_FEED.idFromName("global")).push(event));
  } catch { /* live feed is best-effort only */ }
}

interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  // Anthropic Messages API shape (Claude Code passthrough)
  input_tokens?: number;
  output_tokens?: number;
}

interface LogRow {
  ts: number;
  keyLabel: string;
  path: string;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  status: number;
  latencyMs: number;
  ttftMs: number | null;
  genMs: number | null;
  stream: number;
  errorDetail: string | null;
}

/** One-line, length-capped upstream error text (message only, never bodies/prompts). */
function cleanErrorDetail(status: number, message: string): string {
  const msg = message.replace(/\s+/g, " ").trim().slice(0, 480) || "unknown error";
  return `${status}: ${msg}`.slice(0, 500);
}

function sumStringLengths(v: unknown): number {
  if (typeof v === "string") return v.length;
  if (Array.isArray(v)) return v.reduce((n, item) => n + sumStringLengths(item), 0);
  if (v && typeof v === "object") return Object.values(v as Record<string, unknown>).reduce((n, item) => n + sumStringLengths(item), 0);
  return 0;
}

function deltaTextLength(v: unknown): number {
  if (typeof v === "string") return v.length;
  if (Array.isArray(v)) return v.reduce((n, item) => n + deltaTextLength(item), 0);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return deltaTextLength(o.text) + deltaTextLength(o.content) + deltaTextLength(o.value);
  }
  return 0;
}

/** Rough prompt-size estimate for live display only; exact counts arrive in final usage. */
function estimatePromptTokens(parsed: Record<string, unknown>): number | null {
  const total = sumStringLengths(parsed.messages) + sumStringLengths(parsed.system)
    + sumStringLengths(parsed.input) + sumStringLengths(parsed.tools);
  return total > 0 ? Math.round(total / 4) : null;
}

function errorMessageOf(data: unknown, fallback: string): string {
  if (data && typeof data === "object") {
    const e = (data as { error?: { message?: unknown; type?: unknown }; message?: unknown }).error;
    const raw = e?.message ?? (data as { message?: unknown }).message;
    if (typeof raw === "string" && raw.trim()) {
      const type = typeof e?.type === "string" && e.type ? ` (${e.type})` : "";
      return `${raw}${type}`;
    }
  }
  return fallback;
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Dashboard-Token",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function validateToken(token: string, env: Env): Promise<boolean> {
  if (!token) return false;
  if (env.DASHBOARD_TOKEN && token === env.DASHBOARD_TOKEN) return true;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(
    "SELECT id FROM api_keys WHERE kind = 'admin' AND key_hash = ? AND enabled = 1",
  ).bind(hash).first();
  return Boolean(row);
}

/** Returns the presented dashboard token if it is valid (env token or an enabled admin key), else null. */
async function adminToken(req: Request, env: Env): Promise<string | null> {
  const token = req.headers.get("x-dashboard-token") ?? req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  return (await validateToken(token, env)) ? token : null;
}

async function dbProxyLabel(env: Env, supplied: string): Promise<string | null> {
  const hash = await sha256Hex(supplied);
  const row = await env.DB.prepare(
    "SELECT label FROM api_keys WHERE kind = 'proxy' AND key_hash = ? AND enabled = 1",
  ).bind(hash).first<{ label: string }>();
  return row?.label ?? null;
}

function parseProxyKeys(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf(":");
    if (i > 0) map.set(part.slice(i + 1).trim(), part.slice(0, i).trim());
    else map.set(part, "default");
  }
  return map;
}

async function log(env: Env, row: LogRow): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO logs (ts, key_label, path, model, prompt_tokens, completion_tokens,
        total_tokens, status, latency_ms, ttft_ms, gen_ms, stream, error_detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        row.ts, row.keyLabel, row.path, row.model, row.promptTokens, row.completionTokens,
        row.totalTokens, row.status, row.latencyMs, row.ttftMs, row.genMs, row.stream, row.errorDetail,
      )
      .run();
  } catch (e) {
    // Logging must never break the proxied request.
    console.error("log failed", e);
  }
}

async function dashboard(req: Request, env: Env): Promise<Response> {
  if (!(await adminToken(req, env))) {
    return json({ error: "unauthorized" }, 401);
  }
  const rawDays = Number(new URL(req.url).searchParams.get("days") ?? "7");
  const days = [0, 1, 7, 30, 90].includes(rawDays) ? rawDays : 7;
  const since = days === 0 ? 0 : Date.now() - days * 86_400_000;
  // Adaptive resolution so short ranges still render a trend, not one point:
  // Today = hourly, 7d = 6-hour buckets, otherwise daily. Zero-filled below.
  const bucketMs = days === 1 ? 3_600_000 : days === 7 ? 6 * 3_600_000 : 86_400_000;
  const slotCount = days === 1 ? 24 : days === 7 ? 28 : days === 30 ? 30 : days === 90 ? 90 : 0;

  const [summary, timeseries, byModel, byKey, recent] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(AVG(latency_ms), 0) AS avg_latency_ms,
              COALESCE(AVG(ttft_ms), 0) AS avg_ttft_ms,
              COALESCE(AVG(CASE WHEN gen_ms > 0 THEN completion_tokens * 1000.0 / gen_ms END), 0) AS avg_tps,
              COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS errors,
              COALESCE(SUM(CASE WHEN total_tokens IS NULL THEN 1 ELSE 0 END), 0) AS missing_usage
       FROM logs WHERE ts >= ?`,
    ).bind(since).first(),
    env.DB.prepare(
      `SELECT CAST(ts / ? AS INTEGER) * ? AS bucket_ts,
              COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS tokens,
              COALESCE(SUM(prompt_tokens), 0) AS in_tokens,
              COALESCE(SUM(completion_tokens), 0) AS out_tokens
       FROM logs WHERE ts >= ? GROUP BY bucket_ts ORDER BY bucket_ts`,
    ).bind(bucketMs, bucketMs, since).all<{
      bucket_ts: number; requests: number; tokens: number; in_tokens: number; out_tokens: number;
    }>(),
    env.DB.prepare(
      `SELECT COALESCE(model, 'unknown') AS model, COUNT(*) AS requests,
              COALESCE(SUM(total_tokens), 0) AS tokens
       FROM logs WHERE ts >= ? GROUP BY model ORDER BY tokens DESC LIMIT 10`,
    ).bind(since).all(),
    env.DB.prepare(
      `SELECT key_label, COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS tokens
       FROM logs WHERE ts >= ? GROUP BY key_label ORDER BY tokens DESC`,
    ).bind(since).all(),
    env.DB.prepare(
      `SELECT ts, key_label, path, model, prompt_tokens, completion_tokens, total_tokens,
              status, latency_ms, ttft_ms, gen_ms, stream, error_detail
       FROM logs WHERE ts >= ? ORDER BY ts DESC LIMIT 50`,
    ).bind(since).all(),
  ]);

  // Zero-fill missing buckets so the chart always has a continuous axis.
  const byBucket = new Map(timeseries.results.map((r) => [r.bucket_ts, r]));
  const nowBucket = Math.floor(Date.now() / bucketMs) * bucketMs;
  let startBucket: number;
  if (days === 0) {
    const first = timeseries.results[0]?.bucket_ts ?? nowBucket;
    startBucket = Math.max(first, nowBucket - 365 * 86_400_000);
  } else {
    startBucket = nowBucket - (slotCount - 1) * bucketMs;
  }
  const filledSeries: { day: string; requests: number; tokens: number; in_tokens: number; out_tokens: number }[] = [];
  if (timeseries.results.length > 0) {
    for (let b = startBucket; b <= nowBucket; b += bucketMs) {
      const row = byBucket.get(b);
      const d = new Date(b);
      const label = bucketMs === 86_400_000
        ? d.toISOString().slice(0, 10)
        : `${d.toISOString().slice(0, 13).replace("T", " ")}:00`;
      filledSeries.push({
        day: label,
        requests: row?.requests ?? 0,
        tokens: row?.tokens ?? 0,
        in_tokens: row?.in_tokens ?? 0,
        out_tokens: row?.out_tokens ?? 0,
      });
    }
  }

  return json({
    rangeDays: days,
    summary,
    timeseries: filledSeries,
    byModel: byModel.results,
    byKey: byKey.results,
    recent: recent.results,
  });
}

interface ApiKeyRow {
  id: number;
  kind: string;
  label: string;
  key_hash: string;
  key_prefix: string;
  enabled: number;
  created_at: number;
}

async function getSettings(req: Request, env: Env): Promise<Response> {
  const presented = await adminToken(req, env);
  if (!presented) return json({ error: "unauthorized" }, 401);
  const presentedHash = presented === env.DASHBOARD_TOKEN ? null : await sha256Hex(presented);

  const keys = await env.DB.prepare(
    `SELECT k.id, k.kind, k.label, k.key_hash, k.key_prefix, k.enabled, k.created_at,
            COUNT(l.id) AS requests, COALESCE(SUM(l.total_tokens), 0) AS tokens, MAX(l.ts) AS last_used_at
     FROM api_keys k
     LEFT JOIN logs l ON k.kind = 'proxy' AND l.key_label = k.label
     GROUP BY k.id ORDER BY k.kind, k.created_at`,
  ).all<ApiKeyRow & { requests: number; tokens: number; last_used_at: number | null }>();

  return json({
    keys: keys.results.map((k) => ({
      id: k.id, kind: k.kind, label: k.label, keyPrefix: k.key_prefix,
      enabled: k.enabled === 1, createdAt: k.created_at,
      requests: k.requests, tokens: k.tokens, lastUsedAt: k.last_used_at,
      isCurrent: presentedHash !== null && k.key_hash === presentedHash,
    })),
    env: {
      nvidiaKeyConfigured: Boolean(env.NVIDIA_API_KEY),
      dashboardTokenConfigured: Boolean(env.DASHBOARD_TOKEN),
      proxyKeyLabels: [...parseProxyKeys(env.PROXY_API_KEY).values()],
    },
  });
}

async function createKey(req: Request, env: Env): Promise<Response> {
  if (!(await adminToken(req, env))) return json({ error: "unauthorized" }, 401);
  let body: { kind?: unknown; label?: unknown };
  try { body = (await req.json()) as typeof body; } catch { return json({ error: "invalid JSON" }, 400); }
  const kind = body.kind === "proxy" || body.kind === "admin" ? body.kind : null;
  const label = typeof body.label === "string" ? body.label.trim() : "";
  if (!kind || !/^[A-Za-z0-9 _-]{1,40}$/.test(label)) {
    return json({ error: "kind must be proxy|admin and label 1-40 chars (letters, numbers, space, _ or -)" }, 400);
  }
  const key = `${kind === "proxy" ? "sk-proxy-" : "sk-admin-"}${randomHex(24)}`;
  try {
    await env.DB.prepare(
      "INSERT INTO api_keys (kind, label, key_hash, key_prefix, created_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(kind, label, await sha256Hex(key), key.slice(0, 14), Date.now()).run();
  } catch {
    return json({ error: `a ${kind} key named "${label}" already exists` }, 409);
  }
  // Plaintext is returned exactly once; only its hash is stored.
  return json({ key, kind, label, keyPrefix: key.slice(0, 14) }, 201);
}

async function patchKey(req: Request, env: Env, id: number): Promise<Response> {
  const presented = await adminToken(req, env);
  if (!presented) return json({ error: "unauthorized" }, 401);
  let body: { enabled?: unknown };
  try { body = (await req.json()) as typeof body; } catch { return json({ error: "invalid JSON" }, 400); }
  if (typeof body.enabled !== "boolean") return json({ error: "enabled must be a boolean" }, 400);
  const row = await env.DB.prepare("SELECT * FROM api_keys WHERE id = ?").bind(id).first<ApiKeyRow>();
  if (!row) return json({ error: "not found" }, 404);
  if (!body.enabled && row.kind === "admin" && presented !== env.DASHBOARD_TOKEN && row.key_hash === (await sha256Hex(presented))) {
    return json({ error: "you are signed in with this token; create another admin token before disabling it" }, 409);
  }
  await env.DB.prepare("UPDATE api_keys SET enabled = ? WHERE id = ?").bind(body.enabled ? 1 : 0, id).run();
  return json({ ok: true });
}

async function deleteKey(req: Request, env: Env, id: number): Promise<Response> {
  const presented = await adminToken(req, env);
  if (!presented) return json({ error: "unauthorized" }, 401);
  const row = await env.DB.prepare("SELECT * FROM api_keys WHERE id = ?").bind(id).first<ApiKeyRow>();
  if (!row) return json({ error: "not found" }, 404);
  if (row.kind === "admin" && presented !== env.DASHBOARD_TOKEN && row.key_hash === (await sha256Hex(presented))) {
    return json({ error: "you are signed in with this token; create another admin token before deleting it" }, 409);
  }
  await env.DB.prepare("DELETE FROM api_keys WHERE id = ?").bind(id).run();
  return json({ ok: true });
}

let modelsCache: { at: number; ids: string[] } | null = null;

async function listModels(req: Request, env: Env): Promise<Response> {
  if (!(await adminToken(req, env))) return json({ error: "unauthorized" }, 401);
  if (modelsCache && Date.now() - modelsCache.at < 600_000) {
    return json({ models: modelsCache.ids, cached: true });
  }
  const base = (env.NVIDIA_BASE_URL ?? "https://integrate.api.nvidia.com").replace(/\/$/, "");
  const upstream = await fetch(`${base}/v1/models`, {
    headers: { Authorization: `Bearer ${env.NVIDIA_API_KEY}` },
  });
  if (!upstream.ok) return json({ error: `upstream models returned ${upstream.status}` }, 502);
  const data = (await upstream.json()) as { data?: { id: string }[] };
  const ids = (data.data ?? []).map((m) => m.id).sort();
  modelsCache = { at: Date.now(), ids };
  return json({ models: ids, cached: false });
}

async function proxy(req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const supplied = bearer || (req.headers.get("x-api-key") ?? "").trim();
  const label = parseProxyKeys(env.PROXY_API_KEY).get(supplied) ?? (await dbProxyLabel(env, supplied));
  if (!label) return json({ error: { message: "invalid proxy api key", type: "invalid_request_error" } }, 401);

  const start = Date.now();
  const reqId = crypto.randomUUID();
  const base = (env.NVIDIA_BASE_URL ?? "https://integrate.api.nvidia.com").replace(/\/$/, "");

  let bodyText: string | undefined;
  let model: string | null = null;
  let stream = false;
  let estPromptTokens: number | null = null;
  if (req.method === "POST") {
    bodyText = await req.text();
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      model = typeof parsed.model === "string" ? parsed.model : null;
      stream = parsed.stream === true;
      estPromptTokens = estimatePromptTokens(parsed);
      if (stream && url.pathname.endsWith("/chat/completions")) {
        // Ask upstream to put final token usage in the last stream chunk.
        // Anthropic-format requests (e.g. /v1/messages) reject this OpenAI-only field.
        parsed.stream_options = { ...(parsed.stream_options as object | undefined), include_usage: true };
        bodyText = JSON.stringify(parsed);
      }
    } catch {
      // Not JSON: forward as-is, unlogged model.
    }
  }

  pushLive(env, ctx, {
    type: "started", id: reqId, ts: start, model, keyLabel: label,
    path: url.pathname, stream, estPromptTokens,
  });

  const headers = new Headers(req.headers);
  headers.delete("host");
  headers.delete("authorization");
  headers.delete("x-api-key");
  headers.set("Authorization", `Bearer ${env.NVIDIA_API_KEY}`);
  if (bodyText !== undefined) headers.delete("content-length");

  let upstream: Response;
  try {
    upstream = await fetch(`${base}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body: bodyText !== undefined ? bodyText : undefined,
    });
  } catch (e) {
    const latencyMs = Date.now() - start;
    const errorDetail = cleanErrorDetail(502, `upstream unreachable: ${e instanceof Error ? e.message : String(e)}`);
    pushLive(env, ctx, {
      type: "completed", id: reqId, ts: start, model, keyLabel: label, path: url.pathname, stream,
      status: 502, promptTokens: null, completionTokens: null, totalTokens: null,
      latencyMs, ttftMs: null, genMs: null, errorDetail,
    });
    ctx.waitUntil(log(env, {
      ts: start, keyLabel: label, path: url.pathname, model,
      promptTokens: null, completionTokens: null, totalTokens: null,
      status: 502, latencyMs, ttftMs: null, genMs: null, stream: stream ? 1 : 0, errorDetail,
    }));
    return json({ error: { message: `upstream unreachable: ${String(e)}`, type: "api_error" } }, 502);
  }

  const isStream = stream && upstream.body && (upstream.headers.get("content-type") ?? "").includes("text/event-stream");
  const baseRow = (): Omit<LogRow, "promptTokens" | "completionTokens" | "totalTokens" | "ttftMs" | "genMs" | "latencyMs" | "errorDetail"> => ({
    ts: start, keyLabel: label, path: url.pathname, model, status: upstream.status, stream: stream ? 1 : 0,
  });

  if (isStream) {
    let usage: Usage | null = null;
    let anthropicIn: number | null = null;
    let anthropicOut: number | null = null;
    let ttftMs: number | null = null;
    let streamError: string | null = null;
    let chunks = 0;
    let chars = 0;
    let lastPush = 0;
    let buffer = "";
    const decoder = new TextDecoder();
    const handleLine = (line: string) => {
      if (!line.startsWith("data:")) return;
      try {
        const data = JSON.parse(line.slice(5).trim()) as {
          usage?: Usage; model?: string; type?: string;
          message?: { usage?: Usage; model?: string };
          choices?: {
            delta?: {
              content?: unknown; reasoning_content?: unknown; reasoning?: unknown;
              tool_calls?: { function?: { arguments?: unknown } }[];
            };
          }[];
          delta?: { text?: unknown; thinking?: unknown; partial_json?: unknown };
          error?: { message?: string; type?: string };
        };
        if (data.error?.message) {
          streamError = data.error.type ? `${data.error.message} (${data.error.type})` : data.error.message;
        }
        if (data.usage) usage = data.usage;
        if (data.model) model = data.model;
        // Progress signal only — exact tokens arrive in the final usage chunk.
        // Count visible text plus reasoning and tool-call arguments, which is
        // most of what coding agents emit (and what their TPS counters count).
        let pieceLen = 0;
        const d = data.choices?.[0]?.delta;
        if (d) {
          pieceLen += deltaTextLength(d.content) + deltaTextLength(d.reasoning_content) + deltaTextLength(d.reasoning);
          for (const tc of d.tool_calls ?? []) pieceLen += deltaTextLength(tc.function?.arguments);
        }
        if (data.delta) {
          pieceLen += deltaTextLength(data.delta.text) + deltaTextLength(data.delta.thinking)
            + deltaTextLength(data.delta.partial_json);
        }
        chars += pieceLen;
        // Anthropic stream: input usage arrives on message_start, output on message_delta.
        if (data.type === "message_start" && data.message?.usage) {
          anthropicIn = data.message.usage.input_tokens ?? anthropicIn;
          if (data.message.model) model = data.message.model;
        }
        if (data.type === "message_delta" && data.usage?.output_tokens != null) {
          anthropicOut = data.usage.output_tokens;
        }
      } catch { /* keepalive / partial */ }
    };
    const transform = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (ttftMs === null) ttftMs = Date.now() - start;
        chunks++;
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        lines.forEach(handleLine);
        if (Date.now() - lastPush > 500) {
          lastPush = Date.now();
          pushLive(env, ctx, {
            type: "progress", id: reqId, ts: start, model, keyLabel: label, path: url.pathname, stream,
            elapsedMs: Date.now() - start, ttftMs, chunks, chars, estPromptTokens,
            promptTokens: usage?.prompt_tokens ?? anthropicIn ?? usage?.input_tokens ?? null,
          });
        }
        controller.enqueue(chunk);
      },
      flush() {
        buffer += decoder.decode();
        if (buffer) buffer.split("\n").forEach(handleLine);
        const latencyMs = Date.now() - start;
        const promptTokens = usage?.prompt_tokens ?? anthropicIn ?? usage?.input_tokens ?? null;
        const completionTokens = usage?.completion_tokens ?? anthropicOut ?? usage?.output_tokens ?? null;
        const totalTokens = usage?.total_tokens ?? (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
        const genMs = ttftMs !== null ? latencyMs - ttftMs : null;
        const errorDetail = streamError
          ? cleanErrorDetail(upstream.status, streamError)
          : upstream.status >= 400
            ? cleanErrorDetail(upstream.status, "stream ended with an error")
            : null;
        pushLive(env, ctx, {
          type: "completed", id: reqId, ts: start, model, keyLabel: label, path: url.pathname, stream,
          status: upstream.status, promptTokens, completionTokens, totalTokens, latencyMs, ttftMs, genMs, errorDetail,
        });
        ctx.waitUntil(log(env, {
          ...baseRow(),
          promptTokens, completionTokens, totalTokens, latencyMs, ttftMs, genMs, errorDetail,
        }));
      },
    });
    return new Response(upstream.body.pipeThrough(transform), {
      status: upstream.status,
      headers: upstream.headers,
    });
  }

  if (upstream.body) {
    const textPromise = upstream.clone().text();
    ctx.waitUntil(textPromise.then((text) => {
      let usage: Usage | undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as { usage?: Usage; model?: string };
        usage = (parsed as { usage?: Usage }).usage;
        const m = (parsed as { model?: string }).model;
        if (m) model = m;
      } catch { /* non-JSON upstream body */ }
      const latencyMs = Date.now() - start;
      const promptTokens = usage?.prompt_tokens ?? usage?.input_tokens ?? null;
      const completionTokens = usage?.completion_tokens ?? usage?.output_tokens ?? null;
      const totalTokens = usage?.total_tokens ?? (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
      const errorDetail = upstream.status >= 400
        ? cleanErrorDetail(upstream.status, errorMessageOf(parsed, text))
        : null;
      pushLive(env, ctx, {
        type: "completed", id: reqId, ts: start, model, keyLabel: label, path: url.pathname, stream,
        status: upstream.status, promptTokens, completionTokens, totalTokens,
        latencyMs, ttftMs: null, genMs: latencyMs, errorDetail,
      });
      return log(env, {
        ...baseRow(),
        promptTokens, completionTokens, totalTokens,
        latencyMs, ttftMs: null, genMs: latencyMs, errorDetail,
      });
    }).catch(() => undefined));
  }
  return upstream;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    // Clients configured with a trailing-slash base URL can produce
    // "//v1/messages"; normalize so routing and upstream paths stay canonical.
    if (url.pathname.includes("//")) {
      url.pathname = url.pathname.replace(/\/{2,}/g, "/");
    }
    if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
    if (url.pathname === "/health") return json({ ok: true });
    if (url.pathname === "/api/live") {
      // Browsers cannot set headers on WebSocket upgrades, so the token rides the query string.
      if (!(await validateToken(url.searchParams.get("token") ?? "", env))) {
        return json({ error: "unauthorized" }, 401);
      }
      return env.LIVE_FEED.get(env.LIVE_FEED.idFromName("global")).fetch(req);
    }
    if (url.pathname === "/api/dashboard" && req.method === "GET") return dashboard(req, env);
    if (url.pathname === "/api/settings" && req.method === "GET") return getSettings(req, env);
    if (url.pathname === "/api/models" && req.method === "GET") return listModels(req, env);
    if (url.pathname === "/api/keys" && req.method === "POST") return createKey(req, env);
    const keyMatch = url.pathname.match(/^\/api\/keys\/(\d+)$/);
    if (keyMatch && req.method === "PATCH") return patchKey(req, env, Number(keyMatch[1]));
    if (keyMatch && req.method === "DELETE") return deleteKey(req, env, Number(keyMatch[1]));
    if (url.pathname.startsWith("/v1/")) return proxy(req, env, ctx, url);
    return json({ error: "not found" }, 404);
  },
};
