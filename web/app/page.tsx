"use client";

import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { API_URL, fetchDashboard, type DashboardData } from "@/lib/api";
import Sidebar from "@/components/Sidebar";

const RANGES = [
  { days: 1, label: "Today" },
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 0, label: "All time" },
] as const;

const fmt = (n: number) => new Intl.NumberFormat().format(Math.round(n));
const fmt1 = (n: number) => n.toFixed(1);
const fmtMs = (n: number) => (n >= 1000 ? `${fmt1(n / 1000)}s` : `${Math.round(n)}ms`);
const fmtDate = (t: number) =>
  new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const dash = (n: number | null) => (n === null ? "—" : fmt(n));

function Stat({ label, value, sub, foot }: { label: string; value: string; sub?: string; foot?: ReactNode }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub ? <div className="stat-sub">{sub}</div> : null}
      {foot ?? null}
    </div>
  );
}

function Onboarding() {
  return (
    <section className="panel onboard">
      <h2>No requests logged yet</h2>
      <p className="muted">
        This dashboard only records requests that pass through your proxy. Calls made directly to NVIDIA with your{" "}
        <code>nvapi-…</code> key bypass it and stay invisible here.
      </p>
      <ol className="steps">
        <li>Point any OpenAI-compatible client at the proxy base URL below.</li>
        <li>Authenticate with your <code>sk-proxy-…</code> key instead of the NVIDIA key. The Worker swaps in the real key server-side.</li>
        <li>Requests appear here automatically (refreshes every 5 seconds).</li>
      </ol>
      <div className="code-grid">
        <div>
          <div className="code-title">curl</div>
          <pre>{`curl ${API_URL}/v1/chat/completions \\
  -H "Authorization: Bearer sk-proxy-…" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"<model-id>","messages":[{"role":"user","content":"Say hi"}]}'`}</pre>
        </div>
        <div>
          <div className="code-title">OpenCode (opencode.json)</div>
          <pre>{`{
  "providers": {
    "nvidia-proxy": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "${API_URL}/v1",
        "apiKey": "{env:NVIDIA_PROXY_KEY}"
      },
      "discovery": { "format": "openai" }
    }
  }
}`}</pre>
        </div>
      </div>
    </section>
  );
}

function Breakdown({ title, rows, getName }: { title: string; rows: { name: string; requests: number; tokens: number }[]; getName: (r: (typeof rows)[number]) => string }) {
  const max = Math.max(1, ...rows.map((r) => r.tokens));
  return (
    <section className="panel">
      <h2>{title}</h2>
      {rows.length === 0 ? (
        <p className="empty">No requests in this range yet.</p>
      ) : (
        <ul className="breakdown">
          {rows.map((r, i) => (
            <li key={`${getName(r)}-${i}`}>
              <span className="bd-name" title={getName(r)}>{getName(r)}</span>
              <span className="bd-bar"><span style={{ width: `${(r.tokens / max) * 100}%` }} /></span>
              <span className="bd-num">{fmt(r.tokens)} tok</span>
              <span className="bd-req">{fmt(r.requests)} req</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const fmtCompact = (n: number) =>
  new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n);

interface Pt { x: number; y: number }

/** Catmull-Rom → cubic Bézier smoothing, control points clamped to the plot
 *  area so the curve can never overshoot above the top or below the baseline. */
function smoothPath(pts: Pt[], minY: number, maxY: number): string {
  if (pts.length < 2) return pts.length ? `M${pts[0].x},${pts[0].y}` : "";
  const clampY = (v: number) => Math.min(maxY, Math.max(minY, v));
  let d = `M${pts[0].x},${pts[0].y}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    const c1x = p1.x + (p2.x - p0.x) / 6, c1y = clampY(p1.y + (p2.y - p0.y) / 6);
    const c2x = p2.x - (p3.x - p1.x) / 6, c2y = clampY(p2.y - (p3.y - p1.y) / 6);
    d += `C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
  }
  return d;
}

function TokenChart({ series, mode }: { series: DashboardData["timeseries"]; mode: "cumulative" | "buckets" }) {
  const W = 720, H = 272, padL = 48, padR = 12, padT = 12, padB = 28;
  const iw = W - padL - padR, ih = H - padT - padB;
  const baseline = padT + ih;
  // Append one virtual zero bucket when the latest bucket has data, so the
  // line settles back to the axis inside the plot instead of clipping at the edge.
  const last = series[series.length - 1];
  const hasVirtual = Boolean(last && ((last.in_tokens ?? 0) > 0 || (last.out_tokens ?? 0) > 0));
  const render: DashboardData["timeseries"] = hasVirtual
    ? [...series, { day: "", requests: 0, tokens: 0, in_tokens: 0, out_tokens: 0 }]
    : series;
  const cumulative: number[] = [];
  render.reduce((acc, d) => { const v = acc + (d.tokens ?? (d.in_tokens ?? 0) + (d.out_tokens ?? 0)); cumulative.push(v); return v; }, 0);
  const cumulativeMode = mode === "cumulative";
  const max = cumulativeMode
    ? Math.max(1, cumulative[cumulative.length - 1] ?? 0)
    : Math.max(1, ...series.flatMap((d) => [d.in_tokens ?? 0, d.out_tokens ?? 0]));
  const x = (i: number) => padL + (render.length <= 1 ? iw / 2 : (i / (render.length - 1)) * iw);
  const y = (v: number) => padT + ih - (v / max) * ih;
  const inPts = render.map((d, i) => ({ x: x(i), y: y(d.in_tokens ?? 0) }));
  const outPts = render.map((d, i) => ({ x: x(i), y: y(d.out_tokens ?? 0) }));
  const cumPts = render.map((_, i) => ({ x: x(i), y: y(cumulative[i]) }));
  const area = (pts: Pt[], cls: string) =>
    pts.length > 1 ? <path d={`${smoothPath(pts, padT, baseline)}L${pts[pts.length - 1].x},${baseline}L${pts[0].x},${baseline}Z`} className={cls} /> : null;
  const ticks = [0, max / 2, max];
  const lastRealIdx = render.length - (hasVirtual ? 2 : 1);

  return (
    <svg className="chart-svg" viewBox={`0 0 ${W} ${H}`} role="img"
      aria-label={`Token usage over time: ${series.map((d) => `${d.day} ${fmt(d.in_tokens ?? 0)} in, ${fmt(d.out_tokens ?? 0)} out`).join("; ")}`}>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={padL} x2={W - padR} y1={y(t)} y2={y(t)} className="grid-line" />
          <text x={padL - 8} y={y(t) + 4} textAnchor="end" className="axis-label">{fmtCompact(t)}</text>
        </g>
      ))}
      {cumulativeMode ? (
        <>
          {area(cumPts, "area-cum")}
          {render.length > 1 ? <path d={smoothPath(cumPts, padT, baseline)} className="line-cum" /> : null}
          {lastRealIdx >= 0 && cumulative[lastRealIdx] > 0 ? (
            <circle cx={x(lastRealIdx)} cy={y(cumulative[lastRealIdx])} r={4} className="dot-cum" />
          ) : null}
        </>
      ) : (
        <>
          {area(inPts, "area-in")}
          {area(outPts, "area-out")}
          {render.length > 1 ? <path d={smoothPath(inPts, padT, baseline)} className="line-in" /> : null}
          {render.length > 1 ? <path d={smoothPath(outPts, padT, baseline)} className="line-out" /> : null}
        </>
      )}
      {render.map((d, i) => {
        const inV = d.in_tokens ?? 0, outV = d.out_tokens ?? 0;
        const showLabel = d.day !== "" && (render.length <= 10 || i % Math.ceil(render.length / 6) === 0);
        const hitY = cumulativeMode ? y(cumulative[i]) : y(Math.max(inV, outV));
        return (
          <g key={`${d.day}-${i}`}>
            {!cumulativeMode && inV > 0 ? <circle cx={x(i)} cy={y(inV)} r={3.5} className="dot-in" /> : null}
            {!cumulativeMode && outV > 0 ? <circle cx={x(i)} cy={y(outV)} r={3.5} className="dot-out" /> : null}
            {d.day ? (
              <circle cx={x(i)} cy={hitY} r={11} className="chart-hit">
                <title>{cumulativeMode
                  ? `${d.day}: ${fmt(d.tokens ?? inV + outV)} tokens · ${fmt(cumulative[i])} total · ${fmt(d.requests)} requests`
                  : `${d.day}: ${fmt(inV)} in · ${fmt(outV)} out · ${fmt(d.requests)} requests`}</title>
              </circle>
            ) : null}
            {showLabel ? (
              <text x={x(i)} y={H - 8} textAnchor="middle" className="axis-label">{d.day.slice(5)}</text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

const SHARE_COLORS = ["#76b900", "#5a8f1a", "#c9d1c2", "#8d9888", "#5f6a5a", "#3f473c", "#2e352b", "#232822"];

function ModelShare({ rows }: { rows: DashboardData["byModel"] }) {
  const total = rows.reduce((a, r) => a + r.tokens, 0);
  if (total === 0) return <p className="empty">No requests in this range yet.</p>;
  return (
    <ul className="share-list">
      {rows.map((r, i) => {
        const pct = (r.tokens / total) * 100;
        return (
          <li key={r.model} className="share-row">
            <span className="legend-dot" style={{ background: SHARE_COLORS[i % SHARE_COLORS.length] }} />
            <span className="share-name" title={r.model}>{r.model}</span>
            <span className="share-bar" aria-hidden="true">
              <span style={{ width: `${pct}%`, background: SHARE_COLORS[i % SHARE_COLORS.length] }} />
            </span>
            <span className="share-pct num">{fmt1(pct)}%</span>
            <span className="share-tok num">{fmtCompact(r.tokens)}</span>
          </li>
        );
      })}
    </ul>
  );
}

interface LiveItem {
  id: string;
  ts: number;
  model: string | null;
  keyLabel: string;
  path: string;
  stream: boolean;
  state: "running" | "done";
  ttftMs: number | null;
  chunks: number;
  chars: number;
  status?: number;
  promptTokens?: number | null;
  estPromptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  latencyMs?: number;
  genMs?: number | null;
  errorDetail?: string | null;
  requestBytes?: number | null;
  responseBytes?: number | null;
  estOutTokens?: number | null;
  estRateRecent?: number | null;
  estThinkingTokens?: number | null;
  estTextTokens?: number | null;
  estToolTokens?: number | null;
  estThinkingRate?: number | null;
  estTextRate?: number | null;
  estToolRate?: number | null;
  reasoningTokens?: number | null;
  textTokens?: number | null;
  toolTokens?: number | null;
  splitEstimated?: number;
}

function LivePanel({ items, status, now }: { items: LiveItem[]; status: string; now: number }) {
  const runningItems = items.filter((i) => i.state === "running");
  const running = runningItems.length;
  const sumRunning = (fn: (i: LiveItem) => number) => runningItems.reduce((n, i) => n + fn(i), 0);
  const liveInput = sumRunning((i) => i.promptTokens ?? i.estPromptTokens ?? 0);
  const liveInputEstimated = runningItems.some((i) => i.promptTokens == null);
  const liveThink = sumRunning((i) => i.estThinkingTokens ?? 0);
  const liveText = sumRunning((i) => i.estTextTokens ?? 0);
  const liveTool = sumRunning((i) => i.estToolTokens ?? 0);
  const liveThinkRate = sumRunning((i) => i.estThinkingRate ?? 0);
  const liveTextRate = sumRunning((i) => i.estTextRate ?? 0);
  const liveToolRate = sumRunning((i) => i.estToolRate ?? 0);
  const liveTotalRate = sumRunning((i) => i.estRateRecent ?? 0);
  const mixTotal = liveThink + liveText + liveTool;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  return (
    <section className="panel live-panel" aria-label="Live activity">
      <div className="chart-head">
        <h2>
          Live activity{" "}
          <span className="muted live-status">
            <span className={`live-dot${status === "live" ? "" : " dot-off"}`} aria-hidden="true" />
            {status === "live" ? "connected" : status === "connecting" ? "connecting…" : "reconnecting…"}
            {running > 0 ? ` · ${running} in flight` : ""}
          </span>
        </h2>
        <span className="muted">started → first token → completed, as requests happen</span>
      </div>
      {running > 0 ? (
        <>
          <div className="live-metrics live-totals" aria-label="Live totals across in-flight requests">
            <div className="live-metric">
              <span>Input{running > 1 ? " (all)" : ""}</span>
              <strong>{liveInputEstimated ? "~" : ""}{fmt(liveInput)}</strong>
            </div>
            <div className="live-metric">
              <span><i className="mix-dot mix-think" aria-hidden="true" />Thinking · {fmt1(liveThinkRate)} tok/s</span>
              <strong>{fmt(liveThink)}</strong>
            </div>
            <div className="live-metric">
              <span><i className="mix-dot mix-text" aria-hidden="true" />Output · {fmt1(liveTextRate)} tok/s</span>
              <strong>{fmt(liveText)}</strong>
            </div>
            <div className="live-metric">
              <span><i className="mix-dot mix-tool" aria-hidden="true" />Tools · {fmt1(liveToolRate)} tok/s</span>
              <strong>{fmt(liveTool)}</strong>
            </div>
            {mixTotal > 0 ? (
              <div
                className="mix-bar"
                role="img"
                aria-label={`Generated tokens: ${fmt(liveThink)} thinking, ${fmt(liveText)} output, ${fmt(liveTool)} tools`}
              >
                <span className="mix-think" style={{ width: `${(liveThink / mixTotal) * 100}%` }} />
                <span className="mix-text" style={{ width: `${(liveText / mixTotal) * 100}%` }} />
                <span className="mix-tool" style={{ width: `${(liveTool / mixTotal) * 100}%` }} />
              </div>
            ) : null}
          </div>
          <p className="muted live-submeta">
            {running} in flight · {fmt1(liveTotalRate)} tok/s total · estimates from streamed text, exact counts on completion
          </p>
        </>
      ) : null}
      {items.length === 0 ? (
        <p className="empty">Waiting for requests through the proxy…</p>
      ) : (
        <>
          <ul className="live-list">
            {items.map((i) => {
              const estOut = i.estOutTokens ?? i.chars / 4;
              const genElapsedMs = i.ttftMs !== null ? now - i.ts - i.ttftMs : 0;
              const estRate = genElapsedMs > 500 && estOut > 0 ? (estOut * 1000) / genElapsedMs : 0;
              const recentRate = i.estRateRecent ?? estRate;
              const inLabel = i.promptTokens != null
                ? fmt(i.promptTokens)
                : i.estPromptTokens != null ? `~${fmtCompact(i.estPromptTokens)}` : "—";
              const approx = (n: number | null | undefined) =>
                n != null && n >= 1 ? `~${fmt(n)}` : "—";
              const splitMark = i.splitEstimated ? "~" : "";
              const splitNum = (n: number | null | undefined) =>
                n == null ? "—" : `${splitMark}${fmt(n)}`;
              const hasSplit = i.reasoningTokens != null || i.textTokens != null || i.toolTokens != null;
              const bytesLabel = i.requestBytes != null || i.responseBytes != null
                ? ` · ↓${fmtCompact(i.responseBytes ?? 0)}B received · ↑${fmtCompact(i.requestBytes ?? 0)}B sent`
                : "";
              return (
                <Fragment key={i.id}>
                <li className={i.state === "running" ? "live-row live-running" : "live-row"}>
                  <span className={i.state === "running" ? "pulse-dot" : "done-dot"} aria-hidden="true" />
                  <span className="live-model" title={i.model ?? i.path}>{i.model ?? i.path}</span>
                  <span className="badge">{i.keyLabel}</span>
                  {i.stream ? <span className="badge">stream</span> : null}
                  {i.state === "running" ? (
                    <>
                      <div className="live-metrics">
                        <div className="live-metric">
                          <span>Input</span>
                          <strong>{inLabel}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Thinking</span>
                          <strong>{approx(i.estThinkingTokens)}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Output</span>
                          <strong>{approx(i.estTextTokens ?? (i.estThinkingTokens == null ? estOut : null))}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Tools</span>
                          <strong>{approx(i.estToolTokens)}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Current speed</span>
                          <strong>{recentRate > 0 ? `~${fmt1(recentRate)} tok/s` : "—"}</strong>
                        </div>
                        <div className="live-metric">
                          <span>Average speed</span>
                          <strong>{estRate > 0 ? `~${fmt1(estRate)} tok/s` : "—"}</strong>
                        </div>
                      </div>
                      <span className="live-meta num live-submeta">
                        {fmt1((now - i.ts) / 1000)}s elapsed
                        {i.ttftMs !== null ? ` · first token ${fmtMs(i.ttftMs)}` : " · waiting for first token"}
                        {i.chunks > 0 ? ` · ${fmt(i.chunks)} chunks` : ""}
                        {bytesLabel}
                      </span>
                    </>
                  ) : (
                    <span className="live-meta num">
                      {i.promptTokens != null && i.completionTokens != null
                        ? hasSplit
                          ? `${fmt(i.promptTokens)} in · ${splitNum(i.reasoningTokens)} think · ${splitNum(i.textTokens)} text · ${splitNum(i.toolTokens)} tools · ${fmt(i.completionTokens)} out · ${fmt(i.totalTokens ?? i.promptTokens + i.completionTokens)} tok`
                          : `${fmt(i.promptTokens)} in · ${fmt(i.completionTokens)} out · ${fmt(i.totalTokens ?? i.promptTokens + i.completionTokens)} tok`
                        : i.totalTokens != null ? `${fmt(i.totalTokens)} tok` : "no usage reported"}
                      {i.completionTokens != null && i.genMs ? ` · ${fmt1((i.completionTokens * 1000) / i.genMs)} tok/s` : ""}
                      {` · ${fmtMs(i.latencyMs ?? 0)}`}
                      {i.status !== undefined ? ` · ` : ""}
                      {i.status !== undefined ? (
                        i.errorDetail ? (
                          <button
                            type="button"
                            className={`status-btn ${i.status < 400 ? "ok" : "bad"}`}
                            aria-expanded={expanded.has(i.id)}
                            onClick={() => toggle(i.id)}
                          >
                            {i.status}
                          </button>
                        ) : (
                          <span className={i.status < 400 ? "ok" : "bad"}>{i.status}</span>
                        )
                      ) : null}
                      {i.errorDetail && i.status === undefined ? (
                        <>
                          {` · `}
                          <button
                            type="button"
                            className="status-btn bad"
                            aria-expanded={expanded.has(i.id)}
                            onClick={() => toggle(i.id)}
                          >
                            details
                          </button>
                        </>
                      ) : null}
                    </span>
                  )}
                </li>
                {i.errorDetail && expanded.has(i.id) ? (
                  <li className="error-detail-row">
                    <div className="error-detail">{i.errorDetail}</div>
                  </li>
                ) : null}
                </Fragment>
              );
            })}
          </ul>
          {running > 0 ? (
            <p className="muted chart-note">
              During streaming: thinking, output, tools, and tok/s are estimates from streamed text
              (~4 chars/token); input is exact when the stream reports it, otherwise estimated from request size.
              Exact counts replace them on completion; the thinking/tools split stays estimated unless the
              provider reports reasoning tokens.
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

export default function Page() {
  const [token, setToken] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [days, setDays] = useState<number>(7);
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [chartMode, setChartMode] = useState<"cumulative" | "buckets">("cumulative");
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const [liveItems, setLiveItems] = useState<LiveItem[]>([]);
  const [liveStatus, setLiveStatus] = useState<"connecting" | "live" | "closed">("connecting");
  const [now, setNow] = useState(() => Date.now());
  const tokenRef = useRef<string | null>(null);
  const loadRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    const saved = sessionStorage.getItem("dashboard_token");
    if (saved) { setToken(saved); tokenRef.current = saved; }
  }, []);

  const load = useCallback(async (t: string, d: number) => {
    setLoading(true);
    try {
      const result = await fetchDashboard(t, d);
      setData(result);
      setError(null);
      setUpdatedAt(new Date());
    } catch (e) {
      if (e instanceof Error && e.message === "unauthorized") {
        sessionStorage.removeItem("dashboard_token");
        setToken(null);
        tokenRef.current = null;
        setData(null);
        setError("That token was rejected. Check DASHBOARD_TOKEN matches the Worker secret.");
      } else {
        setError(e instanceof Error ? e.message : "Failed to load dashboard data.");
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (token) void load(token, days);
  }, [token, days, load]);

  useEffect(() => {
    if (!token) return;
    const id = setInterval(() => { if (tokenRef.current) void load(tokenRef.current, days); }, 5_000);
    return () => clearInterval(id);
  }, [token, days, load]);

  useEffect(() => {
    loadRef.current = () => { if (token) void load(token, days); };
  });

  // Fallback while the WebSocket is down: poll stats/recent every 3s so
  // completions still appear promptly (in-flight detail needs the socket).
  useEffect(() => {
    if (!token || liveStatus === "live") return;
    const id = setInterval(() => { if (tokenRef.current) void load(tokenRef.current, days); }, 3000);
    return () => clearInterval(id);
  }, [token, days, load, liveStatus]);

  // 1s clock for in-flight elapsed timers.
  useEffect(() => {
    if (!token) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [token]);

  // Live feed over WebSocket; reconnects automatically.
  useEffect(() => {
    if (!token) return;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    const url = `${API_URL.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://")}/api/live?token=${encodeURIComponent(token)}`;

    const handle = (ev: Record<string, unknown>) => {
      const id = String(ev.id ?? "");
      if (!id) return;
      if (ev.type === "started") {
        setLiveItems((prev) => [{
          id, ts: Number(ev.ts), model: (ev.model as string | null) ?? null,
          keyLabel: String(ev.keyLabel ?? "default"), path: String(ev.path ?? ""),
          stream: Boolean(ev.stream), state: "running" as const, ttftMs: null, chunks: 0, chars: 0,
          estPromptTokens: (ev.estPromptTokens as number | null) ?? null,
          requestBytes: (ev.requestBytes as number | null) ?? null,
        }, ...prev].slice(0, 8));
      } else if (ev.type === "progress") {
        setLiveItems((prev) => {
          const patch = {
            ttftMs: (ev.ttftMs as number | null) ?? null,
            chunks: Number(ev.chunks ?? 0),
            chars: Number(ev.chars ?? 0),
            promptTokens: (ev.promptTokens as number | null) ?? null,
            estPromptTokens: (ev.estPromptTokens as number | null) ?? null,
            completionTokens: (ev.completionTokens as number | null) ?? null,
            requestBytes: (ev.requestBytes as number | null) ?? null,
            responseBytes: (ev.responseBytes as number | null) ?? null,
            estOutTokens: (ev.estOutTokens as number | null) ?? null,
            estRateRecent: (ev.estRateRecent as number | null) ?? null,
            estThinkingTokens: (ev.estThinkingTokens as number | null) ?? null,
            estTextTokens: (ev.estTextTokens as number | null) ?? null,
            estToolTokens: (ev.estToolTokens as number | null) ?? null,
            estThinkingRate: (ev.estThinkingRate as number | null) ?? null,
            estTextRate: (ev.estTextRate as number | null) ?? null,
            estToolRate: (ev.estToolRate as number | null) ?? null,
          };
          const idx = prev.findIndex((i) => i.id === id);
          if (idx === -1) {
            // Request started before this dashboard connected: create the row from progress.
            return [{
              id, ts: Number(ev.ts ?? (Date.now() - Number(ev.elapsedMs ?? 0))),
              model: (ev.model as string | null) ?? null,
              keyLabel: String(ev.keyLabel ?? "default"), path: String(ev.path ?? ""),
              stream: Boolean(ev.stream), state: "running" as const, ...patch,
              promptTokens: patch.promptTokens, estPromptTokens: patch.estPromptTokens,
            }, ...prev].slice(0, 8);
          }
          return prev.map((i, n) => n === idx
            ? {
                ...i,
                ttftMs: patch.ttftMs ?? i.ttftMs,
                chunks: patch.chunks || i.chunks,
                chars: patch.chars || i.chars,
                promptTokens: patch.promptTokens ?? i.promptTokens ?? null,
                estPromptTokens: patch.estPromptTokens ?? i.estPromptTokens ?? null,
                completionTokens: patch.completionTokens ?? i.completionTokens ?? null,
                requestBytes: patch.requestBytes ?? i.requestBytes ?? null,
                responseBytes: patch.responseBytes ?? i.responseBytes ?? null,
                estOutTokens: patch.estOutTokens ?? i.estOutTokens ?? null,
                estRateRecent: patch.estRateRecent ?? i.estRateRecent ?? null,
                estThinkingTokens: patch.estThinkingTokens ?? i.estThinkingTokens ?? null,
                estTextTokens: patch.estTextTokens ?? i.estTextTokens ?? null,
                estToolTokens: patch.estToolTokens ?? i.estToolTokens ?? null,
                estThinkingRate: patch.estThinkingRate ?? i.estThinkingRate ?? null,
                estTextRate: patch.estTextRate ?? i.estTextRate ?? null,
                estToolRate: patch.estToolRate ?? i.estToolRate ?? null,
              }
            : i);
        });
      } else if (ev.type === "completed") {
        const done = {
          state: "done" as const,
          model: (ev.model as string | null) ?? null,
          status: Number(ev.status), promptTokens: (ev.promptTokens as number | null) ?? null,
          completionTokens: (ev.completionTokens as number | null) ?? null,
          totalTokens: (ev.totalTokens as number | null) ?? null,
          latencyMs: Number(ev.latencyMs ?? 0), genMs: (ev.genMs as number | null) ?? null,
          ttftMs: (ev.ttftMs as number | null) ?? null,
          errorDetail: (ev.errorDetail as string | null) ?? null,
          requestBytes: (ev.requestBytes as number | null) ?? null,
          responseBytes: (ev.responseBytes as number | null) ?? null,
          reasoningTokens: (ev.reasoningTokens as number | null) ?? null,
          textTokens: (ev.textTokens as number | null) ?? null,
          toolTokens: (ev.toolTokens as number | null) ?? null,
          splitEstimated: Number(ev.splitEstimated ?? 0),
        };
        setLiveItems((prev) => prev.some((i) => i.id === id)
          ? prev.map((i) => (i.id === id ? { ...i, ...done, model: done.model ?? i.model, ttftMs: done.ttftMs ?? i.ttftMs } : i))
          : [{
              id, ts: Number(ev.ts ?? Date.now()),
              keyLabel: String(ev.keyLabel ?? "default"), path: String(ev.path ?? ""),
              stream: Boolean(ev.stream), chunks: 0, chars: 0, ...done,
            }, ...prev].slice(0, 8));
        loadRef.current();
      }
    };

    const connect = () => {
      setLiveStatus((s) => (s === "live" ? s : "connecting"));
      ws = new WebSocket(url);
      ws.onopen = () => setLiveStatus("live");
      ws.onmessage = (msg) => {
        try { handle(JSON.parse(String(msg.data)) as Record<string, unknown>); } catch { /* malformed event */ }
      };
      ws.onerror = () => ws?.close();
      ws.onclose = () => {
        setLiveStatus("closed");
        if (!closed) retry = setTimeout(connect, 2000);
      };
    };
    connect();
    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      ws?.close();
    };
  }, [token]);

  if (!token) {
    return (
      <main className="gate">
        <form
          className="gate-card"
          onSubmit={(e) => {
            e.preventDefault();
            const t = draft.trim();
            if (!t) return;
            sessionStorage.setItem("dashboard_token", t);
            tokenRef.current = t;
            setToken(t);
          }}
        >
          <h1>NVIDIA API Usage</h1>
          <p>Enter your dashboard token to view token usage and request logs.</p>
          {error ? <p className="error" role="alert">{error}</p> : null}
          <label htmlFor="token">Dashboard token</label>
          <input
            id="token"
            type="password"
            autoComplete="current-password"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="DASHBOARD_TOKEN"
          />
          <button type="submit">Unlock dashboard</button>
        </form>
      </main>
    );
  }

  const s = data?.summary;
  const fallbackItems: LiveItem[] = (data?.recent ?? []).slice(0, 8).map((r, i) => {
    const freshRunning = r.status === 0 && now - r.ts < 600_000;
    return {
      id: `db-${r.ts}-${i}`, ts: r.ts, model: r.model, keyLabel: r.key_label, path: r.path,
      stream: r.stream === 1, state: freshRunning ? "running" as const : "done" as const,
      ttftMs: r.ttft_ms, chunks: 0, chars: 0,
      status: r.status === 0 ? undefined : r.status,
      promptTokens: r.prompt_tokens, completionTokens: r.completion_tokens,
      totalTokens: r.total_tokens,
      latencyMs: r.status === 0 ? undefined : r.latency_ms,
      genMs: r.gen_ms,
      errorDetail: r.error_detail ?? (r.status === 0 && !freshRunning ? "No completion recorded — client may have disconnected." : null),
      reasoningTokens: r.reasoning_tokens,
      textTokens: r.text_tokens,
      toolTokens: r.tool_tokens,
      splitEstimated: r.split_estimated,
    };
  });
  const runningFallback = fallbackItems.filter((i) => i.state === "running");
  const displayItems: LiveItem[] = runningFallback.length > 0
    ? [...runningFallback, ...liveItems.filter((li) => !runningFallback.some((f) => f.ts === li.ts))]
    : liveItems.length > 0 ? liveItems : fallbackItems;

  return (
    <main className="wrap">
      <Sidebar />
      <div className="main-col">
      <header className="page-head">
        <div>
          <h1 className="page-title">Usage</h1>
          <p className="muted page-sub">
            <span className="live-dot" aria-hidden="true" />
            {updatedAt ? `Updated ${updatedAt.toLocaleTimeString()} · refreshes every 5s` : "Loading…"}
            {s && s.missing_usage > 0 ? ` · ${fmt(s.missing_usage)} requests without reported usage` : ""}
          </p>
        </div>
        <div className="range-group" role="group" aria-label="Time range">
          {RANGES.map((r) => (
            <button
              key={r.days}
              className={days === r.days ? "active" : ""}
              onClick={() => setDays(r.days)}
              aria-pressed={days === r.days}
            >
              {r.label}
            </button>
          ))}
        </div>
      </header>

      {error ? <p className="error banner" role="alert">{error} <button onClick={() => token && void load(token, days)}>Retry</button></p> : null}
      {loading && !data ? <p className="muted">Loading usage…</p> : null}

      {s ? (
        <>
          <section className="stats" aria-label="Summary">
            <Stat
              label="Total tokens"
              value={fmt(s.total_tokens)}
              sub={`${fmt(s.prompt_tokens)} in · ${fmt(s.completion_tokens)} out · ${fmt(s.reasoning_tokens)} thinking · ${fmt(s.tool_tokens)} tools`}
              foot={
                s.total_tokens > 0 ? (
                  <div className="split" role="img" aria-label={`${fmt(s.prompt_tokens)} input tokens, ${fmt(s.completion_tokens)} output tokens`}>
                    <span className="split-in" style={{ width: `${(s.prompt_tokens / s.total_tokens) * 100}%` }} />
                    <span className="split-out" style={{ width: `${(s.completion_tokens / s.total_tokens) * 100}%` }} />
                  </div>
                ) : undefined
              }
            />
            <Stat
              label="Requests"
              value={fmt(s.requests)}
              sub={s.errors > 0 ? `${fmt(s.errors)} errors · ${fmt1((s.errors / Math.max(1, s.requests)) * 100)}% error rate` : "no errors"}
            />
            <Stat label="Avg throughput" value={s.avg_tps > 0 ? `${fmt1(s.avg_tps)} tok/s` : "—"} sub="completion tokens per second of generation" />
            <Stat label="Avg first token" value={s.avg_ttft_ms > 0 ? fmtMs(s.avg_ttft_ms) : "—"} sub={`avg total latency ${fmtMs(s.avg_latency_ms)}`} />
          </section>

          <LivePanel items={displayItems} status={liveStatus} now={now} />

          {s.requests === 0 ? <Onboarding /> : null}

          <section className="panel">
            <div className="chart-head">
              <div>
                <div className="big-total">{fmtCompact(s.total_tokens)}</div>
                <p className="muted big-sub">
                  {days === 0 ? "All time" : days === 1 ? fmtDate(Date.now()) : `${fmtDate(Date.now() - (days - 1) * 86_400_000)} – ${fmtDate(Date.now())}`}
                  {` · ${fmt(s.requests)} requests`}
                </p>
              </div>
              <div className="top-actions">
                {chartMode === "buckets" ? (
                  <div className="chart-legend">
                    <span><span className="legend-dot" style={{ background: "#8fce00" }} />Input</span>
                    <span><span className="legend-dot" style={{ background: "#c9d1c2" }} />Output</span>
                    <span className="muted">{fmt(s.prompt_tokens)} in · {fmt(s.completion_tokens)} out</span>
                  </div>
                ) : null}
                <div className="range-group" role="group" aria-label="Chart mode">
                  <button className={chartMode === "cumulative" ? "active" : ""} onClick={() => setChartMode("cumulative")} aria-pressed={chartMode === "cumulative"}>Cumulative</button>
                  <button className={chartMode === "buckets" ? "active" : ""} onClick={() => setChartMode("buckets")} aria-pressed={chartMode === "buckets"}>Per bucket · in/out</button>
                </div>
              </div>
            </div>
            {data && data.timeseries.length > 0 ? (
              <TokenChart series={data.timeseries} mode={chartMode} />
            ) : (
              <p className="empty">No requests in this range yet. Point a client at the proxy and they will show up here.</p>
            )}
            <p className="muted chart-note">
              {chartMode === "cumulative" ? "Cumulative tokens · hover a point for exact counts" : "In/out per bucket · hover a point for exact counts"}
              {days === 1 ? " · hourly" : days === 7 ? " · 6-hour buckets" : days === 0 ? "" : " · daily"}
            </p>
          </section>

          <div className="two-col">
            <section className="panel">
              <h2>Share by model</h2>
              <ModelShare rows={data?.byModel ?? []} />
            </section>
            <Breakdown title="By client key" rows={(data?.byKey ?? []).map((r) => ({ name: r.key_label ?? "default", requests: r.requests, tokens: r.tokens }))} getName={(r) => r.name} />
          </div>

          <section className="panel">
            <h2>Recent requests</h2>
            {data && data.recent.length > 0 ? (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr><th>Time</th><th>Model</th><th>Key</th><th>In</th><th>Think</th><th>Text</th><th>Tools</th><th>Out</th><th>Total</th><th>TTFT</th><th>Tok/s</th><th>Latency</th><th>Status</th></tr>
                  </thead>
                  <tbody>
                    {data.recent.map((r, i) => {
                      const rowKey = `${r.ts}-${i}`;
                      const isOpen = expandedRow === rowKey;
                      return (
                        <Fragment key={rowKey}>
                          <tr>
                            <td className="num">{new Date(r.ts).toLocaleString()}</td>
                            <td>{r.model ?? "—"}</td>
                            <td>{r.key_label}</td>
                            <td className="num">{dash(r.prompt_tokens)}</td>
                            <td className="num">{r.reasoning_tokens == null ? "—" : `${r.split_estimated ? "~" : ""}${fmt(r.reasoning_tokens)}`}</td>
                            <td className="num">{r.text_tokens == null ? "—" : `${r.split_estimated ? "~" : ""}${fmt(r.text_tokens)}`}</td>
                            <td className="num">{r.tool_tokens == null ? "—" : `${r.split_estimated ? "~" : ""}${fmt(r.tool_tokens)}`}</td>
                            <td className="num">{dash(r.completion_tokens)}</td>
                            <td className="num">{dash(r.total_tokens)}</td>
                            <td className="num">{r.ttft_ms === null ? "—" : fmtMs(r.ttft_ms)}</td>
                            <td className="num">{r.completion_tokens !== null && r.gen_ms ? fmt1((r.completion_tokens * 1000) / r.gen_ms) : "—"}</td>
                            <td className="num">{fmtMs(r.latency_ms)}</td>
                            <td>
                              {r.status === 0 ? (
                                <span className={now - r.ts < 600_000 ? "ok" : "bad"}>
                                  {now - r.ts < 600_000 ? "running" : "abandoned"}
                                </span>
                              ) : r.error_detail ? (
                                <button
                                  type="button"
                                  className={`status-btn ${r.status < 400 ? "ok" : "bad"}`}
                                  aria-expanded={isOpen}
                                  onClick={() => setExpandedRow(isOpen ? null : rowKey)}
                                >
                                  {r.status}
                                </button>
                              ) : (
                                <span className={r.status < 400 ? "ok" : "bad"}>{r.status}</span>
                              )}
                            </td>
                          </tr>
                          {r.error_detail && isOpen ? (
                            <tr className="error-row">
                              <td colSpan={13}>
                                <div className="error-detail">{r.error_detail}</div>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="empty">No requests logged in this range.</p>
            )}
          </section>
        </>
      ) : null}
      </div>
    </main>
  );
}
