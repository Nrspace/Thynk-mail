import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase';
import { processCampaignChunk } from '@/lib/campaign-sender';
import { runSequenceTick, type SequenceTickResult } from '@/lib/sequence-scheduler';
import { refreshCampaignStatsMany } from '@/lib/campaign-stats';

export const maxDuration = 300;

// Overall wall-clock budget for one cron invocation, kept comfortably under
// maxDuration so we always have time to return a clean response even if a
// campaign's own 45s chunk runs a little long.
const TICK_BUDGET_MS = 270_000;

// Longest a single campaign may keep sending inside one tick. The old 45s chunk meant at most
// ~45s of sending out of every 60s tick (and every chunk re-paid its setup cost); one long run
// keeps the SES pipe full. The sender renews its lock every wave, so a long run is safe, and a
// tick that fires while a previous one is still running simply backs off (campaign lock).
const MAX_CAMPAIGN_RUN_MS = 220_000;

/**
 * Vercel Cron hits this every minute (see vercel.json). It finds every
 * campaign still in 'sending' status across ALL teams/projects and pushes
 * each one forward by one send chunk, exactly like a manual "Send now"
 * click would. This is what keeps a 5,000-10,000+ contact send moving to
 * completion even if the browser tab that started it gets closed, the
 * laptop sleeps, or the connection drops — previously sending only ever
 * advanced while a browser tab was open and actively polling
 * /api/send/queue, which is why large campaigns would stall partway through
 * with no further batches ever firing.
 */
export async function GET(req: NextRequest) {
  const authHeader = req.headers.get('authorization');
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    return NextResponse.json({ error: 'CRON_SECRET not configured' }, { status: 500 });
  }
  if (authHeader !== `Bearer ${expected}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServerClient();
  const tickStart = Date.now();

  // Sequence scheduler: start any sequence step whose time has arrived (and
  // resume steps that were only waiting on the daily send limit) BEFORE we
  // load the 'sending' campaigns below, so a step that just became due is
  // picked up in this very same tick. Failures here must never stop the
  // normal campaign sending that follows.
  let sequences: SequenceTickResult | { error: string } = { activated: 0, resumed: 0, completed: 0, paused: 0 };
  try {
    sequences = await runSequenceTick();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[cron/send-tick] sequence scheduler failed:', msg);
    sequences = { error: msg };
  }

  const { data: campaigns, error } = await db
    .from('campaigns')
    .select('id, team_id')
    .eq('status', 'sending');

  if (error) {
    return NextResponse.json({ error: `Failed to load sending campaigns: ${error.message}` }, { status: 500 });
  }

  const results: Array<{ campaign_id: string; reason?: string; sent: number; failed: number; total: number }> = [];

  const list = campaigns ?? [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    const left = TICK_BUDGET_MS - (Date.now() - tickStart);
    if (left < 15_000) break; // leave remaining campaigns for the next tick
    // Share the remaining time fairly between the campaigns still waiting, so one big
    // campaign cannot starve the others for the whole tick.
    const budgetMs = Math.max(15_000, Math.min(MAX_CAMPAIGN_RUN_MS, Math.floor((left - 10_000) / (list.length - i))));
    try {
      const outcome = await processCampaignChunk(c.id, c.team_id, undefined, { budgetMs });
      results.push({ campaign_id: c.id, reason: outcome.reason, sent: outcome.sent, failed: outcome.failed, total: outcome.total });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[cron/send-tick]', c.id, msg);
      results.push({ campaign_id: c.id, reason: 'error', sent: 0, failed: 0, total: 0 });
    }
  }

  // Opens / clicks / bounces arrive after sending (webhooks, tracking pixel), so keep the stored
  // counters of recently active campaigns in sync with send_logs even when nothing is being sent.
  try {
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const { data: recent } = await db.from('campaigns').select('id')
      .or(`status.eq.sending,sent_at.gte.${since}`).limit(100);
    await refreshCampaignStatsMany(db, (recent ?? []).map((r: any) => r.id));
  } catch (err: unknown) {
    console.error('[cron/send-tick] stats refresh failed:', err instanceof Error ? err.message : err);
  }

  return NextResponse.json({ processed: results.length, results, sequences });
}
