import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const MessageValidator = require('sns-validator');
const validator = new MessageValidator(); // verifies the message really came from AWS SNS

function validateSnsMessage(message: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    validator.validate(message, (err: Error | null) => (err ? reject(err) : resolve()));
  });
}

type SesEvent = {
  eventType?: string;
  notificationType?: string; // legacy field name used on some SNS payloads
  mail?: { messageId?: string; destination?: string[] };
  bounce?: { bounceType?: string; bounceSubType?: string };
};

/** Apply one parsed SES event to the matching send_logs row + campaign aggregates. */
async function applySesEvent(db: ReturnType<typeof createServerClient>, event: SesEvent) {
  const messageId = event?.mail?.messageId;
  if (!messageId) return;

  const type = event.eventType || event.notificationType;
  const now = new Date().toISOString();

  const cols = 'id, campaign_id, status, opened_at, clicked_at, open_count, click_count';
  // Exact match on the bare SES id (what new sends store)…
  let { data: log } = await db.from('send_logs').select(cols).eq('message_id', messageId).limit(1).maybeSingle();
  // …and fall back to the older "<id@email.amazonses.com>" form that rows sent before the
  // id-normalisation fix were stored with (the migration also rewrites those rows).
  if (!log) {
    ({ data: log } = await db.from('send_logs').select(cols).like('message_id', `<${messageId}@%`).limit(1).maybeSingle());
  }

  if (!log) return; // event for a send Thynk-mail didn't originate (or already purged)

  const bumpCampaign = async (field: 'open_count' | 'click_count' | 'bounce_count') => {
    if (!log.campaign_id) return;
    const rpc = field === 'open_count' ? 'increment_campaign_opens'
      : field === 'click_count' ? 'increment_campaign_clicks'
      : null;
    if (rpc) {
      const { error } = await db.rpc(rpc, { cid: log.campaign_id });
      if (!error) return;
    }
    const { data: camp } = await db.from('campaigns').select(field).eq('id', log.campaign_id).single();
    if (camp) {
      await db.from('campaigns').update({ [field]: ((camp as any)[field] ?? 0) + 1 }).eq('id', log.campaign_id);
    }
  };


  switch (type) {
    case 'Send':
      // No-op: send_logs is already marked 'sent' at send time.
      break;

    case 'Delivery':
      // Only 'sent' -> 'delivered'. Never downgrade opened / clicked / bounced / unsubscribed.
      await db.from('send_logs').update({ status: 'delivered', delivered_at: now })
        .eq('id', log.id).eq('status', 'sent');
      await db.from('send_logs').update({ delivered_at: now }).eq('id', log.id).is('delivered_at', null);
      await db.from('events').insert({ send_log_id: log.id, type: 'delivery', metadata: event });
      break;

    case 'Open': {
      // Count a recipient once: only the call that flips opened_at from NULL bumps the campaign.
      // (The tracking pixel in /api/send/track follows the same rule, so the two sources
      //  can no longer double count the same open.)
      const { data: first } = await db.from('send_logs').update({ opened_at: now })
        .eq('id', log.id).is('opened_at', null).select('id');
      await db.from('send_logs').update({ open_count: (log.open_count ?? 0) + 1 }).eq('id', log.id);
      await db.from('send_logs').update({ status: 'opened' }).eq('id', log.id).in('status', ['sent', 'delivered']);
      await db.from('events').insert({ send_log_id: log.id, type: 'open', metadata: event });
      if (first && first.length > 0) await bumpCampaign('open_count');
      break;
    }

    case 'Click': {
      const { data: first } = await db.from('send_logs').update({ clicked_at: now })
        .eq('id', log.id).is('clicked_at', null).select('id');
      const { data: firstOpen } = await db.from('send_logs').update({ opened_at: now })
        .eq('id', log.id).is('opened_at', null).select('id'); // a click proves an open
      await db.from('send_logs').update({ click_count: (log.click_count ?? 0) + 1 }).eq('id', log.id);
      await db.from('send_logs').update({ status: 'clicked' }).eq('id', log.id).in('status', ['sent', 'delivered', 'opened']);
      await db.from('events').insert({ send_log_id: log.id, type: 'click', metadata: event });
      if (first && first.length > 0) await bumpCampaign('click_count');
      if (firstOpen && firstOpen.length > 0) await bumpCampaign('open_count');
      break;
    }

    case 'Bounce': {
      const b = event.bounce || {};
      // SNS can deliver the same event twice — only the first one counts.
      const { data: firstBounce } = await db.from('send_logs').update({
        status: 'bounced',
        bounced_at: now,
        bounce_type: b.bounceType || null,
        bounce_subtype: b.bounceSubType || null,
        error_message: `SES bounce: ${b.bounceType || 'Unknown'}${b.bounceSubType ? ' / ' + b.bounceSubType : ''}`,
      }).eq('id', log.id).is('bounced_at', null).select('id');
      await db.from('events').insert({ send_log_id: log.id, type: 'bounce', metadata: event });
      if (firstBounce && firstBounce.length > 0) await bumpCampaign('bounce_count');

      // Hard bounces (Permanent) get suppressed like the existing bounce webhook does.
      if (b.bounceType === 'Permanent') {
        const email = event.mail?.destination?.[0];
        if (email) {
          const { data: contact } = await db.from('contacts').select('id, team_id').eq('email', email).limit(1).maybeSingle();
          if (contact?.team_id) {
            await db.from('suppressions').upsert(
              { team_id: contact.team_id, email, reason: 'bounce' },
              { onConflict: 'team_id,email' }
            );
            await db.from('contacts').update({ is_subscribed: false }).eq('id', contact.id);
          }
        }
      }
      break;
    }

    case 'Complaint': {
      await db.from('send_logs').update({ status: 'complained', complained_at: now }).eq('id', log.id);
      await db.from('events').insert({ send_log_id: log.id, type: 'complaint', metadata: event });

      const email = event.mail?.destination?.[0];
      if (email) {
        const { data: contact } = await db.from('contacts').select('id, team_id').eq('email', email).limit(1).maybeSingle();
        if (contact?.team_id) {
          await db.from('suppressions').upsert(
            { team_id: contact.team_id, email, reason: 'complaint' },
            { onConflict: 'team_id,email' }
          );
          await db.from('contacts').update({ is_subscribed: false }).eq('id', contact.id);
        }
      }
      break;
    }

    case 'Reject':
      await db.from('send_logs').update({
        status: 'failed',
        sent_at: null, // SES never sent it, so it must not be counted as sent
        error_message: 'Rejected by SES before sending',
      }).eq('id', log.id);
      break;

    // DeliveryDelay, Rendering Failure, Subscription: informational, no status change
    default:
      break;
  }
}

// ─────────────────────────────────────────────────────────────
// POST /api/webhooks/ses
// SNS posts with Content-Type "text/plain", so this reads the raw body
// itself rather than relying on Next.js's JSON body parsing.
// ─────────────────────────────────────────────────────────────
export async function POST(req: NextRequest) {
  const raw = await req.text();

  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    return new NextResponse('Invalid JSON body', { status: 400 });
  }

  // Verify this really came from AWS SNS before trusting it
  try {
    await validateSnsMessage(body);
  } catch (err) {
    console.error('[ses-webhook] SNS signature validation failed:', (err as Error).message);
    return new NextResponse('Invalid SNS signature', { status: 400 });
  }

  // One-time handshake: SNS requires the endpoint to fetch SubscribeURL to confirm
  if (body.Type === 'SubscriptionConfirmation') {
    try {
      await fetch(body.SubscribeURL);
      console.log('[ses-webhook] SNS subscription confirmed for topic', body.TopicArn);
    } catch (err) {
      console.error('[ses-webhook] Failed to confirm SNS subscription:', (err as Error).message);
    }
    return new NextResponse('OK', { status: 200 });
  }

  if (body.Type === 'UnsubscribeConfirmation') return new NextResponse('OK', { status: 200 });
  if (body.Type !== 'Notification') return new NextResponse('OK', { status: 200 });

  let event: SesEvent;
  try {
    event = JSON.parse(body.Message);
  } catch {
    return new NextResponse('OK', { status: 200 }); // ack anyway so SNS doesn't retry forever
  }

  const db = createServerClient();
  try {
    await applySesEvent(db, event);
  } catch (err) {
    console.error('[ses-webhook] Failed to apply SES event:', (err as Error).message);
  }

  return new NextResponse('OK', { status: 200 });
}
