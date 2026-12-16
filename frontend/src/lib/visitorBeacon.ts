import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { apiPost } from "./api";

// Public routes only. Authenticated workspaces and admin pages are deliberately excluded.
const PUBLIC_ROOTS = new Set([
  "",
  "about",
  "curriculum",
  "quiz",
  "news",
  "dictionary",
  "glossary",
  "tech-dictionary",
  "tech-terms",
  "terminology",
  "verify",
  "check-agreement",
  "contact",
  "a",
  "sign",
  "claim-cert",
  "privacy",
  "terms",
  "signin",
  "apply",
  "library",
]);

export function useVisitorBeacon() {
  const { pathname } = useLocation();

  useEffect(() => {
    const seg = pathname.split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
    if (!PUBLIC_ROOTS.has(seg)) return;

    // Suppress React StrictMode's immediate duplicate effect, but count genuine revisits.
    const key = `d26_hit_${pathname}`;
    const now = Date.now();
    try {
      const previous = Number(sessionStorage.getItem(key) || 0);
      if (previous && now - previous < 2_000) return;
      sessionStorage.setItem(key, String(now));
    } catch {
      /* continue without session deduplication */
    }

    void apiPost("/api/public/hit", {
      path: pathname.slice(0, 300),
      referrer: typeof document !== "undefined" ? document.referrer.slice(0, 500) : "",
    }).catch(() => {
      /* ignore */
    });
  }, [pathname]);
}
