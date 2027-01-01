"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { API_URL } from "@/lib/api";

const LINKS = [
  { href: "/", label: "Overview" },
  { href: "/models", label: "Models" },
  { href: "/settings", label: "Settings" },
] as const;

export default function Sidebar() {
  const pathname = usePathname();
  const [copied, setCopied] = useState(false);
  const baseUrl = `${API_URL}/v1`;

  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true" />
        <span className="brand-name">NVIDIA Usage</span>
      </div>

      <nav className="side-nav" aria-label="Primary">
        <div className="side-section">Monitor</div>
        {LINKS.slice(0, 2).map((l) => (
          <Link key={l.href} href={l.href} className="side-link" aria-current={pathname === l.href ? "page" : undefined}>
            {l.label}
          </Link>
        ))}
        <div className="side-section">Manage</div>
        {LINKS.slice(2).map((l) => (
          <Link key={l.href} href={l.href} className="side-link" aria-current={pathname === l.href ? "page" : undefined}>
            {l.label}
          </Link>
        ))}
      </nav>

      <div className="side-bottom">
        <div className="side-bottom-label">Proxy base URL</div>
        <code className="side-url" title={baseUrl}>{baseUrl}</code>
        <button
          type="button"
          className="side-copy"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(baseUrl);
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            } catch { /* clipboard unavailable */ }
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </aside>
  );
}
