"use client";

import { useEffect, useState } from "react";

/** undefined while loading, null when no token is stored, otherwise the token. */
export function useDashboardToken(): string | null | undefined {
  const [token, setToken] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    setToken(sessionStorage.getItem("dashboard_token"));
  }, []);
  return token;
}

export function clearDashboardToken(): void {
  sessionStorage.removeItem("dashboard_token");
}
