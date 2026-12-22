import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase';

// 1x1 transparent GIF
const PIXEL = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
);

const pixelResponse = () =>
  new NextResponse(PIXEL, {
    headers: {
      'Content-Type': 'image/gif',
      // Proxies must not cache the pixel, otherwise repeat opens are never seen (or are seen late).
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      Pragma: 'no-cache',
    },
  });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Open / click tracking.
 *
 * COUNTING RULES (this is what fixes the inflated "Opens" number):
 *  - A recipient counts ONCE as opened and ONCE as clicked. Only the request that actually
 *    flips opened_at / clicked_at from NULL counts as "the" open / click — repeat hits
 *    (re-opening the mail, image proxies re-fetching the pixel, preview panes) only bump the
 *    per-recipient counter on send_logs and never touch the campaign totals.
 *  - A click also marks the mail as opened (the pixel is often blocked by mail clients).
 *  - Because only the NULL -> value transition counts, the tracking pixel and the SES "Open" event
 *    can never double count the same recipient. The cron tick also re-counts every recent campaign
 *    from send_logs once a minute (refresh_campaign_stats), so any drift self-heals.
 *  - A late open must never overwrite a more important status (bounced / complained / unsubscribed).
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const id = searchParams.get('id');
  const event = searchParams.get('event');
  const url = searchParams.get('url');

  if (!id || !event || !UUID_RE.test(id)) return pixelResponse();

  const db = createServerClient();
  const now = new Date().toISOString();
  const ip = req.headers.get('x-forwarded-for') ?? '';
  const ua = req.headers.get('user-agent') ?? '';

  /** Marks opened_at once. Returns the campaign id when THIS call was the first open. */
  async function recordOpen(): Promise<string | null> {
    const { data: first } = await db
      .from('send_logs')
      .update({ opened_at: now })
      .eq('id', id)
      .is('opened_at', null)
      .select('campaign_id');

    // Advance the status only from the "plain" states, never over bounced / clicked / etc.
    await db.from('send_logs').update({ status: 'opened' }).eq('id', id).in('status', ['sent', 'delivered']);

    if (first && first.length > 0) return first[0].campaign_id ?? null;
    return null;
  }

  async function bumpCampaign(rpc: 'increment_campaign_opens' | 'increment_campaign_clicks', campaignId: string | null) {
    if (!campaignId) return;
    const { error } = await db.rpc(rpc, { cid: campaignId });
    if (error) console.error(`[track] ${rpc} failed:`, error.message);
  }

  async function bumpLogCounter(field: 'open_count' | 'click_count') {
    const { data } = await db.from('send_logs').select(field).eq('id', id).maybeSingle();
    if (data) await db.from('send_logs').update({ [field]: ((data as any)[field] ?? 0) + 1 }).eq('id', id);
  }

  if (event === 'open') {
    try {
      const firstOpenCampaign = await recordOpen();
      await bumpLogCounter('open_count');
      await bumpCampaign('increment_campaign_opens', firstOpenCampaign);
      await db.from('events').insert({ send_log_id: id, type: 'open', ip_address: ip, user_agent: ua });
    } catch (err) {
      console.error('[track] open failed:', err);
    }
    return pixelResponse();
  }

  if (event === 'click' && url) {
    // searchParams.get() has already URL-decoded the value once; decoding it again (as the old
    // code did) corrupts links that contain %XX sequences and throws on a stray '%'.
    let target: URL | null = null;
    try {
      target = new URL(url);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') target = null;
    } catch { target = null; }
    if (!target) return new NextResponse('Invalid link', { status: 400 });

    try {
      const { data: first } = await db
        .from('send_logs')
        .update({ clicked_at: now })
        .eq('id', id)
        .is('clicked_at', null)
        .select('campaign_id');

      // A click proves the mail was opened.
      const { data: firstOpen } = await db
        .from('send_logs')
        .update({ opened_at: now })
        .eq('id', id)
        .is('opened_at', null)
        .select('campaign_id');

      await db.from('send_logs').update({ status: 'clicked' }).eq('id', id).in('status', ['sent', 'delivered', 'opened']);
      await bumpLogCounter('click_count');

      await bumpCampaign('increment_campaign_clicks', first?.[0]?.campaign_id ?? null);
      await bumpCampaign('increment_campaign_opens', firstOpen?.[0]?.campaign_id ?? null);

      await db.from('events').insert({
        send_log_id: id, type: 'click', metadata: { url: target.toString() }, ip_address: ip, user_agent: ua,
      });
    } catch (err) {
      // Never block the visitor from reaching the link because tracking failed.
      console.error('[track] click failed:', err);
    }

    return NextResponse.redirect(target.toString());
  }

  return pixelResponse();
}
