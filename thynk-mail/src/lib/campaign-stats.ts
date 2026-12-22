import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Campaign counters (sent / opens / clicks / bounces) are ALWAYS re-counted from
 * send_logs — one row per recipient — and never incremented.
 *
 * Why: the old code did `open_count = open_count + 1` on every tracking-pixel hit
 * (repeat opens, Apple/Gmail image proxies) AND on every SES "Open" event, so opens
 * drifted far above reality; and "sent" was `count(status = 'sent')`, but a log's
 * status moves on to delivered / opened / clicked / bounced / unsubscribed, so every
 * engaged recipient silently dropped out of "sent".
 *
 * Definitions (unique recipients):
 *   sent    = send_logs.sent_at IS NOT NULL          (SES accepted it)
 *   opened  = opened_at OR clicked_at IS NOT NULL     (a click proves an open)
 *   clicked = clicked_at IS NOT NULL
 *   bounced = status bounced/complained OR bounced_at IS NOT NULL
 *
 * Uses the SQL function refresh_campaign_stats (migration-fix-counts-and-speed.sql);
 * falls back to computing the same numbers with count queries if it is not installed yet.
 */
export async function refreshCampaignStats(db: SupabaseClient, campaignId: string): Promise<void> {
  const { error } = await db.rpc('refresh_campaign_stats', { cid: campaignId });
  if (!error) return;

  const count = async (build: (q: any) => any) => {
    const { count: c } = await build(
      db.from('send_logs').select('*', { count: 'exact', head: true }).eq('campaign_id', campaignId)
    );
    return c ?? 0;
  };
  const [sent, opened, clicked, bounced] = await Promise.all([
    count(q => q.not('sent_at', 'is', null)),
    count(q => q.or('opened_at.not.is.null,clicked_at.not.is.null')),
    count(q => q.not('clicked_at', 'is', null)),
    count(q => q.or('status.in.(bounced,complained),bounced_at.not.is.null')),
  ]);
  await db.from('campaigns').update({
    sent_count: sent, open_count: opened, click_count: clicked, bounce_count: bounced,
  }).eq('id', campaignId);
}

export async function refreshCampaignStatsMany(db: SupabaseClient, campaignIds: string[]): Promise<void> {
  const ids = Array.from(new Set(campaignIds.filter(Boolean)));
  if (!ids.length) return;
  await Promise.all(ids.map(id => refreshCampaignStats(db, id).catch(err => {
    console.error('[campaign-stats] refresh failed for', id, err instanceof Error ? err.message : err);
  })));
}
