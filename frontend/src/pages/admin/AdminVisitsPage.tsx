import { useEffect, useState } from "react";
import { apiFetch } from "../../lib/authApi";

type VisitRow = {
  id: string;
  ip: string;
  path: string;
  referrer: string | null;
  userAgent: string | null;
  createdAt: string;
};

type PageBreakdownRow = {
  path: string;
  pageViews: number;
  uniqueVisitors: number;
};

type VisitsPayload = {
  total: number;
  today: number;
  uniqueIpsTotal: number;
  uniqueIpsToday: number;
  pageBreakdown: PageBreakdownRow[];
  items: VisitRow[];
};

export function AdminVisitsPage() {
  const [data, setData] = useState<VisitsPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiFetch<VisitsPayload>("/api/ops/visits")
      .then(setData)
      .catch((err: unknown) =>
        setError(err instanceof Error ? err.message : "Failed to load"),
      );
  }, []);

  if (error) return <p className="status error">{error}</p>;
  if (!data) return <p>Loading visitor analytics…</p>;

  return (
    <div className="ops-page">
      <div className="ops-page__head">
        <div>
          <h2>Visitors</h2>
          <p className="muted">Unique client IPs and public page activity · rolling 30-day retention</p>
        </div>
      </div>

      <div className="stat-grid">
        <article>
          <h3>Unique visitors today</h3>
          <p className="stat">{data.uniqueIpsToday}</p>
        </article>
        <article>
          <h3>Unique visitors · 30 days</h3>
          <p className="stat">{data.uniqueIpsTotal}</p>
        </article>
        <article>
          <h3>Page views today</h3>
          <p className="stat">{data.today}</p>
        </article>
        <article>
          <h3>Page views · 30 days</h3>
          <p className="stat">{data.total}</p>
        </article>
      </div>

      <div className="ops-page__head">
        <div>
          <h3>Most visited public pages</h3>
          <p className="muted">Page activity by route over the retained 30-day period</p>
        </div>
      </div>
      <div className="table-wrap">
        <table className="ops-table">
          <thead>
            <tr>
              <th>Page route</th>
              <th>Page views</th>
              <th>Unique IP visitors</th>
            </tr>
          </thead>
          <tbody>
            {data.pageBreakdown.map((row) => (
              <tr key={row.path}>
                <td><code>{row.path}</code></td>
                <td>{row.pageViews}</td>
                <td>{row.uniqueVisitors}</td>
              </tr>
            ))}
            {data.pageBreakdown.length === 0 ? (
              <tr>
                <td colSpan={3} className="muted">No page breakdown available yet</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <div className="table-wrap">
        <table className="ops-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Visitor IP</th>
              <th>Public page visited</th>
              <th>Referrer</th>
            </tr>
          </thead>
          <tbody>
            {data.items.map((row) => (
              <tr key={row.id}>
                <td>{new Date(row.createdAt).toLocaleString()}</td>
                <td><code>{row.ip}</code></td>
                <td>{row.path}</td>
                <td className="muted">{row.referrer || ""}</td>
              </tr>
            ))}
            {data.items.length === 0 ? (
              <tr>
                <td colSpan={4} className="muted">No public page activity recorded yet</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}
