import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase';
import { requireProjectContext } from '@/lib/api-auth';
import { getSendStats, sumBuckets, pct } from '@/lib/report-stats';
import { refreshCampaignStatsMany } from '@/lib/campaign-stats';

export const dynamic = 'force-dynamic';

// Same range logic as the dashboard (plus 'year' = current calendar year).
function getDateRange(rangeParam: string, from?: string | null, to?: string | null): { since: Date; until: Date } {
  const now = new Date();
  const until = to ? new Date(to + 'T23:59:59') : new Date();
  if (rangeParam === 'custom' && from) return { since: new Date(from + 'T00:00:00'), until };

  let since: Date;
  switch (rangeParam) {
    case 'today': since = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0); break;
    case 'week': {
      const day = now.getDay();
      const diff = day === 0 ? -6 : 1 - day;
      since = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diff, 0, 0, 0);
      break;
    }
    case '15':  since = new Date(now); since.setDate(since.getDate() - 15);  break;
    case '30':  since = new Date(now); since.setDate(since.getDate() - 30);  break;
    case '90':  since = new Date(now); since.setDate(since.getDate() - 90);  break;
    case '180': since = new Date(now); since.setDate(since.getDate() - 180); break;
    case '7':   since = new Date(now); since.setDate(since.getDate() - 7);   break;
    case 'year':
    default:    since = new Date(now.getFullYear(), 0, 1); break;
  }
  return { since, until };
}

/**
 * GET /api/reports?range=year|today|week|7|15|30|90|180|custom&from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Response shape (what app/reports/page.tsx reads):
 *   { totals, daily[], monthly[], accountStats[], campaigns[] }
 *
 * NOTE: this file previously contained a copy of /api/email-status/campaigns, so the Reports page
 * received `{ campaigns }` only and every total / chart was empty or zero.
 */
export async function GET(req: NextRequest) {
  const guard = await requireProjectContext();
  if (!guard.ok) return guard.response;
  const { projectId } = guard.ctx;

  const db = createServerClient();
  const { searchParams } = new URL(req.url);
  const range = searchParams.get('range') ?? 'year';
  const { since, until } = getDateRange(range, searchParams.get('from'), searchParams.get('to'));

  const [buckets, accountsRes, campaignsRes] = await Promise.all([
    getSendStats(db, projectId, since, until),
    db.from('email_accounts').select('id, name, email, provider').eq('team_id', projectId),
    db.from('campaigns')
      .select('id, name, status, sent_count, open_count, click_count, bounce_count, created_at')
      .eq('team_id', projectId).order('created_at', { ascending: false }).limit(200),
  ]);

  // ── totals ──
  const t = sumBuckets(buckets);
  const totals = {
    sent: t.sent, opened: t.opened, clicked: t.clicked, bounced: t.bounced, unsubscribed: t.unsubscribed,
    openRate: pct(t.opened, t.sent), clickRate: pct(t.clicked, t.sent), bounceRate: pct(t.bounced, t.sent),
  };

  // ── daily (every day in the range, so charts have no gaps) ──
  const dailyMap = new Map<string, { date: string; sent: number; opened: number; clicked: number; bounced: number; failed: number }>();
  for (const b of buckets) {
    const d = dailyMap.get(b.day) ?? { date: b.day, sent: 0, opened: 0, clicked: 0, bounced: 0, failed: 0 };
    d.sent += b.sent; d.opened += b.opened; d.clicked += b.clicked; d.bounced += b.bounced; d.failed += b.failed;
    dailyMap.set(b.day, d);
  }
  const daily = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));

  // ── monthly ──
  const monthMap = new Map<string, { month: string; sent: number; opened: number; clicked: number; bounced: number; failed: number }>();
  for (const d of daily) {
    const month = d.date.slice(0, 7);
    const m = monthMap.get(month) ?? { month, sent: 0, opened: 0, clicked: 0, bounced: 0, failed: 0 };
    m.sent += d.sent; m.opened += d.opened; m.clicked += d.clicked; m.bounced += d.bounced; m.failed += d.failed;
    monthMap.set(month, m);
  }
  const monthly = Array.from(monthMap.values()).sort((a, b) => a.month.localeCompare(b.month));

  // ── per account ──
  const accountStats = (accountsRes.data ?? []).map((a: any) => {
    const mine = buckets.filter(b => b.account_id === a.id);
    const s = sumBuckets(mine);
    return {
      id: a.id, name: a.name, email: a.email, provider: a.provider,
      sent: s.sent, delivered: s.delivered, opened: s.opened, clicked: s.clicked, bounced: s.bounced, failed: s.failed,
    };
  });

  // ── campaigns: re-count the ones shown so the table always matches the logs ──
  const campaignRows = campaignsRes.data ?? [];
  await refreshCampaignStatsMany(db, campaignRows.slice(0, 50).map((c: any) => c.id));
  const { data: fresh } = campaignRows.length
    ? await db.from('campaigns')
        .select('id, name, status, sent_count, open_count, click_count, bounce_count, created_at')
        .eq('team_id', projectId).order('created_at', { ascending: false }).limit(200)
    : { data: [] as any[] };

  return NextResponse.json(
    { totals, daily, monthly, accountStats, campaigns: fresh ?? campaignRows },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
