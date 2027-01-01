"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  createKey,
  deleteKey,
  fetchSettings,
  setKeyEnabled,
  type ApiKeyMeta,
  type KeyKind,
  type SettingsData,
} from "@/lib/api";
import { clearDashboardToken, useDashboardToken } from "@/lib/useDashboardToken";
import Sidebar from "@/components/Sidebar";

const fmt = (n: number) => new Intl.NumberFormat().format(Math.round(n));

function KeySection({
  kind,
  title,
  description,
  rows,
  token,
  reload,
  showUsage,
}: {
  kind: KeyKind;
  title: string;
  description: string;
  rows: ApiKeyMeta[];
  token: string;
  reload: () => Promise<void>;
  showUsage: boolean;
}) {
  const [label, setLabel] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h2>{title}</h2>
      <p className="muted section-desc">{description}</p>

      {created ? (
        <div className="secret-once" role="alert">
          <p>
            <strong>New {kind} key created — shown once.</strong> Copy it into your password manager now; it cannot be
            retrieved later (only its hash is stored).
          </p>
          <div className="secret-row">
            <code>{created}</code>
            <button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(created);
                  setCopied(true);
                } catch {
                  setCopied(false);
                }
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
            <button type="button" onClick={() => { setCreated(null); setCopied(false); }}>Done</button>
          </div>
        </div>
      ) : null}

      <form
        className="create-row"
        onSubmit={(e) => {
          e.preventDefault();
          const name = label.trim();
          if (!name || busy) return;
          void act(async () => {
            setCreated(await createKey(token, kind, name));
            setLabel("");
          });
        }}
      >
        <label htmlFor={`new-${kind}`}>Name for the new {kind} key</label>
        <input
          id={`new-${kind}`}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder={kind === "proxy" ? "e.g. opencode, laptop, script" : "e.g. phone, backup"}
          maxLength={40}
        />
        <button type="submit" disabled={busy || !label.trim()}>Create {kind} key</button>
      </form>
      {error ? <p className="error" role="alert">{error}</p> : null}

      {rows.length === 0 ? (
        <p className="empty">No {kind} keys yet.</p>
      ) : (
        <ul className="key-list">
          {rows.map((k) => (
            <li key={k.id} className="key-row">
              <span className="key-main">
                <span className="key-label">{k.label}</span>
                {k.isCurrent ? <span className="badge">this session</span> : null}
                <span className={`badge ${k.enabled ? "badge-on" : "badge-off"}`}>{k.enabled ? "enabled" : "disabled"}</span>
                <code className="key-prefix">{k.keyPrefix}…</code>
              </span>
              <span className="key-meta">
                created {new Date(k.createdAt).toLocaleDateString()}
                {showUsage
                  ? ` · ${fmt(k.requests)} requests · ${fmt(k.tokens)} tokens${k.lastUsedAt ? ` · last used ${new Date(k.lastUsedAt).toLocaleString()}` : " · never used"}`
                  : ""}
              </span>
              <span className="key-actions">
                <button
                  type="button"
                  disabled={busy || k.isCurrent}
                  title={k.isCurrent ? "You are signed in with this token" : undefined}
                  onClick={() => void act(() => setKeyEnabled(token, k.id, !k.enabled))}
                >
                  {k.enabled ? "Disable" : "Enable"}
                </button>
                <button
                  type="button"
                  className="danger"
                  disabled={busy || k.isCurrent}
                  title={k.isCurrent ? "You are signed in with this token" : undefined}
                  onClick={() => {
                    if (window.confirm(`Delete the ${kind} key "${k.label}"? Clients using it will be rejected immediately.`)) {
                      void act(() => deleteKey(token, k.id));
                    }
                  }}
                >
                  Delete
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function SettingsPage() {
  const token = useDashboardToken();
  const [data, setData] = useState<SettingsData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      setData(await fetchSettings(token));
      setError(null);
    } catch (e) {
      if (e instanceof Error && e.message === "unauthorized") {
        clearDashboardToken();
        window.location.href = "/";
      } else {
        setError(e instanceof Error ? e.message : "Failed to load settings.");
      }
    }
  }, [token]);

  useEffect(() => { void load(); }, [load]);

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
          <h1>Settings</h1>
          <p>Enter your dashboard token on the home page first, then come back here.</p>
          <Link className="gate-link" href="/">Go to dashboard</Link>
        </div>
      </main>
    );
  }

  const proxyKeys = (data?.keys ?? []).filter((k) => k.kind === "proxy");
  const adminKeys = (data?.keys ?? []).filter((k) => k.kind === "admin");

  return (
    <main className="wrap">
      <Sidebar />
      <div className="main-col">
      <header className="page-head">
        <div>
          <p className="page-eyebrow">Configuration</p>
          <h1 className="page-title">Settings</h1>
          <p className="muted page-sub"><span className="live-dot" aria-hidden="true" />Keys are stored hashed — full values are shown only once, at creation.</p>
        </div>
      </header>

      {error ? <p className="error banner" role="alert">{error} <button onClick={() => void load()}>Retry</button></p> : null}
      {!data && !error ? <p className="muted" style={{ marginTop: 16 }}>Loading settings…</p> : null}

      {data ? (
        <>
          <KeySection
            kind="proxy"
            title="Proxy API keys"
            description="Clients (OpenCode, scripts) authenticate to the proxy with these instead of your NVIDIA key. Usage below is aggregated from the request log."
            rows={proxyKeys}
            token={token}
            reload={load}
            showUsage
          />
          {data.env.proxyKeyLabels.length > 0 ? (
            <p className="muted env-note">
              Also active from the <code>PROXY_API_KEY</code> secret: {data.env.proxyKeyLabels.join(", ")}. These are managed with{" "}
              <code>wrangler secret put</code>, not here.
            </p>
          ) : null}

          <KeySection
            kind="admin"
            title="Dashboard tokens"
            description="Anyone with one of these tokens can open this dashboard and manage keys. Create a spare before rotating or deleting one — the token you are signed in with is protected from deletion."
            rows={adminKeys}
            token={token}
            reload={load}
            showUsage={false}
          />

          <section className="panel">
            <h2>Upstream NVIDIA key</h2>
            <p className="muted section-desc">
              {data.env.nvidiaKeyConfigured
                ? "Configured as the NVIDIA_API_KEY Worker secret. Its value is never displayed or sent to the browser."
                : "Not configured — set it with the command below."}{" "}
              Rotate it any time (old clients keep working, they only hold proxy keys):
            </p>
            <pre className="cmd-box">cd worker
npx wrangler secret put NVIDIA_API_KEY</pre>
            <p className="muted">
              Dashboard login via environment secret: {data.env.dashboardTokenConfigured ? "configured (DASHBOARD_TOKEN)" : "not set"}.
              Rotate the same way with <code>npx wrangler secret put DASHBOARD_TOKEN</code> — admin tokens above keep working.
            </p>
          </section>
        </>
      ) : null}
      </div>
    </main>
  );
}
