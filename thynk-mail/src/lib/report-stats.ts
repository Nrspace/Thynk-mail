import type { SupabaseClient } from '@supabase/supabase-js';

export interface StatBucket {
  day: string;               // YYYY-MM-DD (UTC)
  account_id: string | null;
  sent: number; delivered: number; opened: number; clicked: number;
  bounced: number; failed: number; unsubscribed: number;
}

/**
 * Day x account buckets of send_logs for one project, counted with the SAME rules as the
 * campaign counters (campaign-stats.ts):
 *   sent = sent_at set · opened = opened_at or clicked_at · clicked = clicked_at ·
 *   bounced = bounced/complained · delivered = sent and not bounced.
 *
 * (The old dashboard derived everything from `status`, which keeps changing — so a sent mail that
 *  was later bounced or unsubscribed stopped counting as sent, and "opened" ignored anything that
 *  had since moved on to another status.)
 *
 * Uses the SQL function reports_summary (migration-fix-counts-and-speed.sql); falls back to
 * paging through send_logs if it is not installed yet.
 */
export async function getSendStats(db: SupabaseClient, teamId: string, since: Date, until: Date): Promise<StatBucket[]> {
  const { data, error } = await db.rpc('reports_summary', {
    p_team: teamId, p_since: since.toISOString(), p_until: until.toISOString(),
  });
  if (!error && data) {
    return (data as any[]).map(r => ({
      day: String(r.day), account_id: r.account_id ?? null,
      sent: Number(r.sent), delivered: Number(r.delivered), opened: Number(r.opened), clicked: Number(r.clicked),
      bounced: Number(r.bounced), failed: Number(r.failed), unsubscribed: Number(r.unsubscribed),
    }));
  }

  // ---- fallback: page through the logs of this project's campaigns ----
  const campaignIds: string[] = [];
  for (let from = 0; ; from += 1000) {
    const { data: rows } = await db.from('campaigns').select('id').eq('team_id', teamId).range(from, from + 999);
    campaignIds.push(...(rows ?? []).map((r: any) => r.id));
    if ((rows ?? []).length < 1000) break;
  }
  const map = new Map<string, StatBucket>();
  const sinceMs = since.getTime(), untilMs = until.getTime();
  for (let i = 0; i < campaignIds.length; i += 100) {
    const chunk = campaignIds.slice(i, i + 100);
    for (let from = 0; ; from += 1000) {
      const { data: logs } = await db.from('send_logs')
        .select('account_id, status, sent_at, created_at, opened_at, clicked_at, bounced_at')
        .in('campaign_id', chunk).neq('status', 'queued').range(from, from + 999);
      for (const l of logs ?? []) {
        const when = new Date((l as any).sent_at ?? (l as any).created_at).getTime();
        if (when < sinceMs || when > untilMs) continue;
        const day = new Date(when).toISOString().slice(0, 10);
        const key = `${day}|${(l as any).account_id ?? ''}`;
        const b = map.get(key) ?? { day, account_id: (l as any).account_id ?? null, sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, failed: 0, unsubscribed: 0 };
        const x = l as any;
        const bounced = x.status === 'bounced' || x.status === 'complained' || !!x.bounced_at;
        if (x.sent_at) { b.sent++; if (!bounced) b.delivered++; }
        if (x.opened_at || x.clicked_at) b.opened++;
        if (x.clicked_at) b.clicked++;
        if (bounced) b.bounced++;
        if (x.status === 'failed') b.failed++;
        if (x.status === 'unsubscribed') b.unsubscribed++;
        map.set(key, b);
      }
      if ((logs ?? []).length < 1000) break;
    }
  }
  return Array.from(map.values());
}

export function sumBuckets(buckets: StatBucket[]) {
  const t = { sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, failed: 0, unsubscribed: 0 };
  for (const b of buckets) {
    t.sent += b.sent; t.delivered += b.delivered; t.opened += b.opened; t.clicked += b.clicked;
    t.bounced += b.bounced; t.failed += b.failed; t.unsubscribed += b.unsubscribed;
  }
  return t;
}

export const pct = (n: number, d: number) => (d > 0 ? +((n / d) * 100).toFixed(1) : 0);
