"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { fetchDashboard, fetchModels } from "@/lib/api";
import { clearDashboardToken, useDashboardToken } from "@/lib/useDashboardToken";
import Sidebar from "@/components/Sidebar";

const fmt = (n: number) => new Intl.NumberFormat().format(Math.round(n));

function displayName(id: string): string {
  const last = id.split("/").pop() ?? id;
  return last
    .replace(/[-_]+/g, " ")
    .replace(/(^|\s)(\w)/g, (_, sp: string, ch: string) => sp + ch.toUpperCase());
}

function modelType(id: string): string {
  const s = id.toLowerCase();
  if (s.includes("whisper") || s.includes("transcri") || s.includes("audio")) return "Transcription";
  if (s.includes("embed")) return "Embedding";
  if (s.includes("-vl") || s.includes("vision") || s.includes("multimodal") || s.includes("omni")) return "Vision";
  return "Chat";
}

export default function ModelsPage() {
  const token = useDashboardToken();
  const [models, setModels] = useState<string[] | null>(null);
  const [usage, setUsage] = useState<Map<string, { tokens: number; requests: number }>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    fetchModels(token)
      .then((m) => { setModels(m); setError(null); })
      .catch((e: unknown) => {
        if (e instanceof Error && e.message === "unauthorized") {
          clearDashboardToken();
          window.location.href = "/";
        } else {
          setError(e instanceof Error ? e.message : "Failed to load models.");
        }
      });
    fetchDashboard(token, "all")
      .then((d) => setUsage(new Map(d.byModel.map((r) => [r.model ?? "", { tokens: r.tokens, requests: r.requests }]))))
      .catch(() => { /* usage column is best-effort */ });
  }, [token]);

  const filtered = useMemo(
    () => (models ?? []).filter((m) => m.toLowerCase().includes(query.trim().toLowerCase())),
    [models, query],
  );

  if (token === undefined) {
    return (
      <main className="wrap">
        <Sidebar />
        <div className="main-col"><p className="muted">Loading…</p></div>
      </main>
    );
  }
  if (token === null) {
    return (
      <main className="gate">
        <div className="gate-card">
          <h1>Models</h1>
          <p>Enter your dashboard token on the home page first, then come back here.</p>
          <Link className="gate-link" href="/">Go to dashboard</Link>
        </div>
      </main>
    );
  }

  return (
    <main className="wrap">
      <Sidebar />
      <div className="main-col">
        <header className="page-head">
          <div>
            <p className="page-eyebrow">Catalog</p>
            <h1 className="page-title">Models</h1>
            <p className="muted page-sub">Everything NVIDIA currently serves on your key, via the proxy’s cached catalog.</p>
          </div>
        </header>

        <section className="panel">
          <div className="models-head">
            <h2>{models ? `${filtered.length} of ${models.length} models` : "Models"}</h2>
            <input
              className="search-input"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search models…"
              aria-label="Search models"
            />
          </div>
          {error ? <p className="error" role="alert">{error}</p> : null}
          {!models && !error ? <p className="empty">Loading model catalog…</p> : null}
          {models && filtered.length === 0 ? <p className="empty">No models match “{query}”.</p> : null}
          {filtered.length > 0 ? (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr><th>Model</th><th>Type</th><th className="num">Tokens used</th><th className="num">Requests</th><th aria-label="Actions" /></tr>
                </thead>
                <tbody>
                  {filtered.map((m) => {
                    const u = usage.get(m);
                    return (
                      <tr key={m}>
                        <td>
                          <div className="model-name">{displayName(m)}</div>
                          <div className="model-id">{m}</div>
                        </td>
                        <td>{modelType(m)}</td>
                        <td className="num">{u ? fmt(u.tokens) : "—"}</td>
                        <td className="num">{u ? fmt(u.requests) : "—"}</td>
                        <td className="num">
                          <button
                            type="button"
                            className="copy-btn"
                            onClick={async () => {
                              try {
                                await navigator.clipboard.writeText(m);
                                setCopied(m);
                              } catch {
                                setCopied(null);
                              }
                            }}
                          >
                            {copied === m ? "Copied" : "Copy ID"}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
      </div>
    </main>
  );
}
