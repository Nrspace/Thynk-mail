import { createServerClient } from '@/lib/supabase';
import { refreshCampaignStats } from '@/lib/campaign-stats';
import { sendEmail, getSesMaxSendRate } from '@/lib/smtp-router';
import { buildFinalHtml } from '@/lib/template-renderer';
import { fetchAllRows, runInChunks, DB_IN_CHUNK_SIZE, PAGE_SIZE } from '@/lib/db-paginate';
import type { EmailAccount, Contact } from '@/types';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// Safety margin below the account's AWS-reported MaxSendRate so normal
// jitter (a slightly slow SES response, GC pause, etc.) never tips us over
// into throttling. 0.85 keeps real throughput under the ceiling; if SES still throttles, the
// sender backs off and retries (see isThrottleError) instead of failing the email.
const RATE_SAFETY_MARGIN = 0.85;

// Picks the next account with remaining daily capacity, cycling through the
// list. Returns null when ALL accounts are exhausted for the day.
class AccountRotator {
  private accounts: EmailAccount[];
  private sentToday: Map<string, number>;
  private idx: number;
  private todayUTC: string;

  constructor(accounts: EmailAccount[]) {
    this.todayUTC = new Date().toISOString().slice(0, 10);
    this.accounts = accounts;
    this.sentToday = new Map(
      accounts.map(a => [
        a.id,
        (a.last_reset_date ?? '') < this.todayUTC ? 0 : (a.sent_today ?? 0),
      ])
    );
    this.idx = 0;
  }

  next(): EmailAccount | null {
    const n = this.accounts.length;
    for (let i = 0; i < n; i++) {
      const acc = this.accounts[(this.idx + i) % n];
      const used = this.sentToday.get(acc.id) ?? 0;
      if (used < acc.daily_limit) {
        this.idx = (this.idx + i + 1) % n;
        return acc;
      }
    }
    return null;
  }

  recordSent(accountId: string) {
    this.sentToday.set(accountId, (this.sentToday.get(accountId) ?? 0) + 1);
  }

  getSentToday(accountId: string) {
    return this.sentToday.get(accountId) ?? 0;
  }

  hasCapacity(accountId: string, dailyLimit: number) {
    return (this.sentToday.get(accountId) ?? 0) < dailyLimit;
  }
}


export type ChunkEmitter = (event: string, data: Record<string, unknown>) => void;

export interface ChunkOutcome {
  ok: boolean;
  /** true once the campaign has nothing left to do this invocation (finished, paused, or failed-out) */
  stopped: boolean;
  reason?: 'done' | 'paused' | 'failed' | 'chunk_budget' | 'error';
  message?: string;
  sent: number;
  failed: number;
  unsubscribed?: number;
  total: number;
}

export interface ChunkOptions {
  /** Max wall-clock time to keep sending in this invocation. */
  budgetMs?: number;
}

/** Default budget for the browser-driven (SSE) path, which re-POSTs between chunks. */
const DEFAULT_BATCH_TIME_BUDGET_MS = 45_000;

/** A failed send is retried this many times in total, then left as permanently failed. */
const MAX_ATTEMPTS = 3;

/** Max logs pulled from the DB per invocation (a 4-minute cron run sends ~3-5k). */
const MAX_LOGS_PER_TICK = 6000;

/** Hard ceiling on emails fired concurrently in one wave. */
const MAX_WAVE = 50;

/** Pause the campaign only after this many SYSTEMIC failures in a row (see isRecipientError). */
const SYSTEMIC_FAIL_LIMIT = 10;

/** Rows per INSERT when creating the queued send_logs (a body, not a URL, so it can be large). */
const INSERT_CHUNK = 1000;

/** SES said "slow down" — not the recipient's fault and not a real failure: retry later. */
const isThrottleError = (msg: string) =>
  /throttl|maximum sending rate|rate exceeded|too many requests|\b454\b|\b421\b|Daily message quota/i.test(msg);

/**
 * Errors caused by ONE bad address (typo, no such domain, suppressed…). These must never
 * pause a whole campaign — one bad address in a 10k list used to trip the old
 * "5 failures in a row" safeguard and freeze the campaign (and the sequence behind it).
 */
const isRecipientError = (msg: string) =>
  /illegal address|invalid (address|recipient|email|domain)|address.*(invalid|not valid|malformed|rejected)|recipient|mailbox|no such user|user unknown|unroutable|domain.*(not found|invalid)|suppression|MessageRejected.*(address|recipient)|Missing final '@domain'|bad destination/i.test(msg);

/**
 * Processes one time-boxed chunk of a campaign's send (resumable — safe to
 * call repeatedly; already-sent contacts are always skipped). Used by:
 *  - /api/send/queue (SSE route, driven by the browser while a tab is open)
 *  - /api/cron/send-tick (keeps campaigns moving even if every browser tab is closed)
 *
 * IMPORTANT — concurrency: this function is wrapped by the exported
 * processCampaignChunk below, which takes out a short-lived lock on the
 * campaign row before calling this. Do not call this un-exported inner
 * function directly from a route handler.
 */
async function processCampaignChunkLocked(
  campaignId: string,
  teamId: string,
  emit: ChunkEmitter = () => {},
  budgetMs: number = DEFAULT_BATCH_TIME_BUDGET_MS,
): Promise<ChunkOutcome> {
  const db = createServerClient();
  const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000';

  // Status writes are always guarded with `.eq('status','sending')` so a worker can never
  // overwrite a pause/cancel the user (or the sequence scheduler) made while it was running,
  // and can never drag a finished ('sent') campaign back to 'sending'.
  const setStatusIfSending = (patch: Record<string, unknown>) =>
    db.from('campaigns').update(patch).eq('id', campaignId).eq('status', 'sending');

  const fail = async (msg: string): Promise<ChunkOutcome> => {
    await setStatusIfSending({ status: 'failed' });
    emit('error', { error: msg });
    return { ok: false, stopped: true, reason: 'failed', message: msg, sent: 0, failed: 0, total: 0 };
  };

  const { data: campaign, error: cErr } = await db
    .from('campaigns').select('*').eq('id', campaignId).eq('team_id', teamId).single();
  if (cErr || !campaign) return fail(`Campaign not found: ${cErr?.message ?? 'no data'}`);

  // Nothing to do if it isn't actively sending (draft/paused/done/failed/cancelled)
  if (campaign.status !== 'sending') {
    return { ok: true, stopped: true, reason: 'done', sent: campaign.sent_count ?? 0, failed: 0, total: campaign.total_recipients ?? 0 };
  }

  const rawAccountIds: string[] = Array.isArray(campaign.account_ids) && campaign.account_ids.length
    ? campaign.account_ids
    : campaign.account_id
      ? [campaign.account_id]
      : [];
  if (!rawAccountIds.length) return fail('No sending account(s) assigned to this campaign');

  const { data: accountRows, error: aErr } = await db
    .from('email_accounts').select('*').in('id', rawAccountIds);
  if (aErr || !accountRows?.length) return fail(`Email account(s) not found: ${aErr?.message ?? 'no data'}`);

  const activeAccounts = accountRows.filter((a: any) => a.is_active);
  if (!activeAccounts.length) return fail('All selected email accounts are inactive');

  const todayUTC = new Date().toISOString().slice(0, 10);
  for (const acc of activeAccounts) {
    const lastReset = acc.last_reset_date ?? '';
    if (lastReset < todayUTC) {
      await db.from('email_accounts').update({ sent_today: 0, last_reset_date: todayUTC }).eq('id', acc.id);
      acc.sent_today = 0;
      acc.last_reset_date = todayUTC;
    }
  }

  const rotator = new AccountRotator(activeAccounts as EmailAccount[]);
  emit('status', { status: 'sending', accounts: activeAccounts.length });

  const listIds: string[] = campaign.list_ids ?? [];
  // Sequence follow-up steps (step 2+) take their recipients from the send
  // logs of an earlier step instead of from contact lists.
  const audienceCampaignId: string | null = campaign.audience_campaign_id ?? null;
  if (!audienceCampaignId && !listIds.length) return fail('No recipient lists selected');

  // A send that SUCCEEDED but whose status write got lost would be sent again on the next tick
  // (duplicate e-mail), so log updates are retried a few times before giving up.
  const updateLog = async (id: string, patch: Record<string, unknown>) => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const { error } = await db.from('send_logs').update(patch).eq('id', id);
      if (!error) return;
      if (attempt === 3) console.error('[campaign-sender] could not update send_log', id, error.message);
      else await sleep(200 * attempt);
    }
  };

  // Cheap count-only helper for this campaign's send_logs (no rows transferred).
  const countLogs = async (build: (q: any) => any = q => q): Promise<number> => {
    const { count } = await build(
      db.from('send_logs').select('*', { count: 'exact', head: true }).eq('campaign_id', campaignId)
    );
    return count ?? 0;
  };

  // Has this campaign already been initialized (eligible list computed,
  // 'queued' send_logs created for everyone)? If yes we skip the one-time
  // contact/suppression scan below.
  let existingLogCount = await countLogs();

  // A previous run may have died half-way through creating the queued logs (total_recipients
  // is only written AFTER every log exists). If nothing has been sent yet, wipe the partial
  // set and rebuild it, otherwise the missing recipients would silently never be emailed.
  if (existingLogCount > 0 && !(campaign.total_recipients > 0)) {
    if ((await countLogs(q => q.not('sent_at', 'is', null))) === 0) {
      await db.from('send_logs').delete().eq('campaign_id', campaignId);
      existingLogCount = 0;
    }
  }

  let total = campaign.total_recipients ?? 0;

  // A sequence follow-up must wait until the step it is based on has fully sent,
  // otherwise "who opened / didn't open" would be computed from an incomplete list.
  if (!existingLogCount && audienceCampaignId) {
    const { data: src } = await db.from('campaigns').select('status').eq('id', audienceCampaignId).maybeSingle();
    if (!src || src.status !== 'sent') {
      emit('status', { status: 'waiting', message: 'Waiting for the previous email in the sequence to finish' });
      return { ok: true, stopped: true, reason: 'paused', message: 'Waiting for previous sequence email', sent: 0, failed: 0, total: 0 };
    }
  }

  if (!existingLogCount) {
    // ---- One-time setup: runs exactly once per campaign, on its very first tick ----
    // A sequence follow-up step with nobody left to email is a normal outcome
    // (e.g. "only people who didn't open" and everyone opened) — close it out
    // as sent-to-0 so the sequence moves on, rather than marking it failed.
    const finishEmptyAudience = async (): Promise<ChunkOutcome> => {
      await setStatusIfSending({
        status: 'sent', total_recipients: 0, sent_count: 0, sent_at: new Date().toISOString(),
      });
      emit('done', { success: true, sent: 0, failed: 0, unsubscribed: 0, total: 0 });
      return { ok: true, stopped: true, reason: 'done', sent: 0, failed: 0, unsubscribed: 0, total: 0 };
    };

    let contactIds: string[];
    if (audienceCampaignId) {
      try {
        const srcLogs = await fetchAllRows<{ contact_id: string; opened_at: string | null; clicked_at: string | null }>((from, to) =>
          db.from('send_logs').select('contact_id, opened_at, clicked_at')
            .eq('campaign_id', audienceCampaignId)
            // "Received" = SES accepted it and it did not bounce / complain. sent_at is used
            // (not status) because status moves on to opened / clicked / unsubscribed later.
            .not('sent_at', 'is', null)
            .not('status', 'in', '(bounced,complained)')
            .order('id').range(from, to)
        );
        const cond = campaign.audience_condition ?? 'all';
        // A click implies the email was opened even if the tracking pixel was blocked.
        const engaged = (l: { opened_at: string | null; clicked_at: string | null }) => ({
          opened: !!(l.opened_at || l.clicked_at), clicked: !!l.clicked_at,
        });
        contactIds = Array.from(new Set(
          srcLogs.filter(l => {
            const e = engaged(l);
            switch (cond) {
              case 'opened':      return e.opened;
              case 'not_opened':  return !e.opened;
              case 'clicked':     return e.clicked;
              case 'not_clicked': return !e.clicked;
              default:            return true;
            }
          }).map(l => l.contact_id)
        ));
      } catch (err: unknown) {
        return fail(`Failed to load previous sequence step recipients: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!contactIds.length) return finishEmptyAudience();
    } else {
      let clRows: { contact_id: string }[];
      try {
        clRows = await fetchAllRows<{ contact_id: string }>((from, to) =>
          db.from('contact_lists').select('contact_id').in('list_id', listIds).order('contact_id').range(from, to)
        );
      } catch (err: unknown) {
        return fail(`Failed to load contact lists: ${err instanceof Error ? err.message : String(err)}`);
      }

      contactIds = Array.from(new Set(clRows.map(r => r.contact_id)));
      if (!contactIds.length) return fail('No contacts in selected lists');
    }

    const contacts = await runInChunks(contactIds, DB_IN_CHUNK_SIZE, async (chunk) => {
      const { data, error } = await db.from('contacts').select('*').in('id', chunk).eq('is_subscribed', true);
      if (error) throw new Error(`Failed to load contacts: ${error.message}`);
      return data ?? [];
    });

    let suppressed = new Set<string>();
    if (contacts.length > 0 && campaign.team_id) {
      const emails = contacts.map((c: Contact) => c.email);
      const suppressionRows = await runInChunks(emails, DB_IN_CHUNK_SIZE, async (chunk) => {
        const { data, error } = await db.from('suppressions').select('email').eq('team_id', campaign.team_id).in('email', chunk);
        if (error) throw new Error(`Failed to check suppressions: ${error.message}`);
        return data ?? [];
      });
      suppressed = new Set(suppressionRows.map((s: any) => s.email));
    }

    // De-duplicate by e-mail address too: the same address imported twice (different
    // contact rows) must not be e-mailed twice.
    const seenEmails = new Set<string>();
    const eligible = contacts.filter((c: Contact) => {
      const key = (c.email ?? '').trim().toLowerCase();
      if (!key || suppressed.has(c.email) || seenEmails.has(key)) return false;
      seenEmails.add(key);
      return true;
    });
    if (!eligible.length) {
      return audienceCampaignId ? finishEmptyAudience() : fail('All contacts are suppressed or unsubscribed');
    }

    total = eligible.length;

    const logRows = eligible.map((c: Contact) => ({
      campaign_id: campaignId, contact_id: c.id, account_id: rawAccountIds[0], status: 'queued',
    }));
    await runInChunks(logRows, INSERT_CHUNK, async (chunk) => {
      const { error } = await db.from('send_logs').insert(chunk);
      if (error) throw new Error(`Failed to create send logs: ${error.message}`);
      return [];
    });
    // Written LAST: its presence marks the setup as complete (see the half-created-logs check above).
    await db.from('campaigns').update({ total_recipients: total }).eq('id', campaignId);
  }

  const [sentCount0, failCount0, unsubCount0] = await Promise.all([
    countLogs(q => q.not('sent_at', 'is', null)),
    countLogs(q => q.eq('status', 'failed')),
    countLogs(q => q.eq('status', 'unsubscribed').is('sent_at', null)),
  ]);
  let sentCount = sentCount0;
  let failCount = failCount0;
  let unsubscribedCount = unsubCount0;

  // Anything still to do: queued, or failed with retries left.
  const countPending = async () =>
    (await countLogs(q => q.eq('status', 'queued'))) +
    (await countLogs(q => q.eq('status', 'failed').lt('attempts', MAX_ATTEMPTS)));

  const numBatches = total >= 10000 ? 3 : total >= 5000 ? 2 : 1;
  const batchSize = Math.max(1, Math.ceil(total / numBatches));
  const batchNumberFor = (doneCount: number) => Math.min(numBatches, Math.floor(doneCount / batchSize) + 1);
  let lastAnnouncedBatch = 0;
  const announceBatchIfNeeded = (doneCount: number) => {
    if (numBatches <= 1) return;
    const b = batchNumberFor(doneCount);
    if (b !== lastAnnouncedBatch) {
      lastAnnouncedBatch = b;
      emit('batch_start', {
        batch: b, totalBatches: numBatches,
        rangeStart: (b - 1) * batchSize + 1, rangeEnd: Math.min(b * batchSize, total), total,
      });
    }
  };

  emit('progress', { sent: sentCount, failed: 0, total, pct: total ? Math.round((sentCount / total) * 100) : 0, batch: batchNumberFor(sentCount), totalBatches: numBatches });

  // Every account's REAL AWS-enforced send rate (cached for a few minutes in smtp-router).
  const accountRates = new Map<string, number>();
  await Promise.all(activeAccounts.map(async (acc: any) => {
    accountRates.set(acc.id, await getSesMaxSendRate(acc as EmailAccount));
  }));

  const currentTotalRate = () => {
    let rate = 0;
    for (const acc of activeAccounts) {
      if (rotator.hasCapacity(acc.id, acc.daily_limit)) rate += accountRates.get(acc.id) ?? 5;
    }
    return rate;
  };

  // Next batch of work: everything 'queued' first; only once the queue is empty do we make
  // a retry pass over failed sends that still have attempts left.
  type LogRow = { id: string; contact_id: string; status: string; attempts: number | null };
  const loadLogs = async (retryPass: boolean): Promise<LogRow[] | null> => {
    const out: LogRow[] = [];
    let from = 0;
    while (out.length < MAX_LOGS_PER_TICK) {
      let q = db.from('send_logs').select('id, contact_id, status, attempts').eq('campaign_id', campaignId);
      q = retryPass ? q.eq('status', 'failed').lt('attempts', MAX_ATTEMPTS) : q.eq('status', 'queued');
      const { data, error } = await q.order('id').range(from, from + PAGE_SIZE - 1);
      if (error) return null;
      if (!data || data.length === 0) break;
      out.push(...(data as LogRow[]));
      if (data.length < PAGE_SIZE) break;
      from += PAGE_SIZE;
    }
    return out;
  };

  let logsArr = await loadLogs(false);
  if (logsArr === null) return fail('Failed to load queued send logs');
  if (!logsArr.length) {
    logsArr = await loadLogs(true);
    if (logsArr === null) return fail('Failed to load failed send logs for retry');
  }

  // Marks the campaign finished (only if nobody paused/cancelled it meanwhile) and re-counts
  // every counter from send_logs so the numbers shown in the UI are exact.
  const finalize = async (): Promise<ChunkOutcome> => {
    const sentNow = await countLogs(q => q.not('sent_at', 'is', null));
    const failedNow = await countLogs(q => q.eq('status', 'failed'));
    const unsubNow = await countLogs(q => q.eq('status', 'unsubscribed').is('sent_at', null));
    const finalStatus = sentNow === 0 && failedNow > 0 ? 'failed' : 'sent';
    await setStatusIfSending({ status: finalStatus, sent_at: new Date().toISOString() });
    await refreshCampaignStats(db, campaignId);
    emit('done', { success: finalStatus === 'sent', sent: sentNow, failed: failedNow, unsubscribed: unsubNow, total, totalBatches: numBatches });
    return { ok: true, stopped: true, reason: 'done', sent: sentNow, failed: failedNow, unsubscribed: unsubNow, total };
  };

  if (!logsArr.length) return finalize(); // nothing left to send

  // Contacts for just this batch — a handful of chunked round trips.
  const batchContactIds = Array.from(new Set(logsArr.map(l => l.contact_id)));
  const batchContacts = await runInChunks(batchContactIds, DB_IN_CHUNK_SIZE, async (chunk) => {
    const { data, error } = await db.from('contacts').select('*').in('id', chunk);
    if (error) throw new Error(`Failed to load contacts: ${error.message}`);
    return data ?? [];
  });
  const eligibleById = new Map(batchContacts.map((c: Contact) => [c.id, c]));

  let systemicFails = 0;
  const batchStart = Date.now();
  let batchStoppedEarly = false;
  let stoppedExternally = false;
  let idx = 0;
  let wavesSinceCheck = 0;

  while (idx < logsArr.length) {
    if (Date.now() - batchStart > budgetMs) { batchStoppedEarly = true; break; }

    const totalRate = currentTotalRate();
    if (totalRate <= 0) {
      await setStatusIfSending({ status: 'paused', pause_reason: 'daily_limit' });
      await refreshCampaignStats(db, campaignId);
      const message = `Daily sending limit reached. ${Math.max(0, total - sentCount - failCount - unsubscribedCount)} contacts queued for tomorrow.`;
      emit('done', { success: true, sent: sentCount, failed: failCount, total, paused: true, message });
      return { ok: true, stopped: true, reason: 'paused', message, sent: sentCount, failed: failCount, total };
    }

    // One "wave" = roughly one second's worth of capacity across all active accounts
    // combined, sent concurrently, then paced to ~1/sec so we stay under what SES allows.
    const waveSize = Math.max(1, Math.min(MAX_WAVE, Math.floor(totalRate * RATE_SAFETY_MARGIN)));
    const waveStart = Date.now();

    type Assigned = { log: LogRow; contact: Contact; account: EmailAccount };
    const assigned: Assigned[] = [];
    while (assigned.length < waveSize && idx < logsArr.length) {
      const log = logsArr[idx];
      idx++;
      const contact = eligibleById.get(log.contact_id);
      if (!contact) continue;
      const account = rotator.next();
      if (!account) break; // exhausted mid-wave — handle after this wave settles
      assigned.push({ log, contact, account: account as EmailAccount });
    }

    if (!assigned.length) continue;

    // Final unsubscribe check right before sending: someone can opt out (or hard-bounce)
    // at any point while a large send is still working through the list.
    const waveEmails = Array.from(new Set(assigned.map(a => a.contact.email)));
    const { data: newlySuppressed } = await db
      .from('suppressions').select('email').eq('team_id', campaign.team_id).in('email', waveEmails);
    const suppressedNow = new Set((newlySuppressed ?? []).map((s: any) => s.email));
    const isBlocked = (a: Assigned) => suppressedNow.has(a.contact.email) || a.contact.is_subscribed === false;

    const toSend = assigned.filter(a => !isBlocked(a));
    const toSkip = assigned.filter(a => isBlocked(a));
    if (toSkip.length) {
      unsubscribedCount += toSkip.length;
      await Promise.all(toSkip.map(({ log }) =>
        db.from('send_logs').update({ status: 'unsubscribed' }).eq('id', log.id)
      ));
    }

    if (toSend.length) {
      announceBatchIfNeeded(sentCount + failCount);

      const sendResults = await Promise.all(toSend.map(async ({ log, contact, account }) => {
        const vars: Record<string, string> = {
          first_name: contact.first_name ?? '', last_name: contact.last_name ?? '', email: contact.email,
          ...(contact.metadata ?? {}),
        };
        const html = buildFinalHtml(campaign.html_body, log.id, APP_URL, vars);
        const unsub = `${APP_URL}/unsubscribe?id=${log.id}`;
        const result = await sendEmail({
          account,
          to: contact.email,
          toName: `${contact.first_name ?? ''} ${contact.last_name ?? ''}`.trim() || undefined,
          subject: campaign.subject,
          html,
          text: campaign.text_body ?? '',
          fromName: account.name || account.email,
          fromEmail: account.email,
          replyTo: campaign.reply_to ?? undefined,
          headers: { 'List-Unsubscribe': `<${unsub}>` },
        });
        return { log, contact, account, result };
      }));

      // Persist the whole wave with parallel writes (the old code awaited two DB calls per
      // email one after another, which made every wave take 2-3x longer than the send itself).
      const nowIso = new Date().toISOString();
      const perAccountOk = new Map<string, number>();
      const writes: PromiseLike<unknown>[] = [];
      let throttled = 0;
      let pauseForFailures: string | null = null;

      for (const { log, contact, account, result } of sendResults) {
        if (result.success) {
          sentCount++;
          systemicFails = 0;
          rotator.recordSent(account.id);
          perAccountOk.set(account.id, (perAccountOk.get(account.id) ?? 0) + 1);
          writes.push(updateLog(log.id, {
            status: 'sent', account_id: account.id, message_id: result.messageId ?? null,
            sent_at: nowIso, error_message: null,
          }));
        } else {
          const errMsg = result.error ?? 'Unknown error';
          if (isThrottleError(errMsg)) {
            // Not a real failure — leave the log as it is; it is picked up again shortly.
            throttled++;
            emit('warn', { error: `SES throttled — slowing down (${errMsg})`, to: contact.email });
            continue;
          }
          failCount++;
          if (!isRecipientError(errMsg)) systemicFails++;
          writes.push(updateLog(log.id, {
            status: 'failed', account_id: account.id, error_message: errMsg.slice(0, 500),
            attempts: (log.attempts ?? 0) + 1,
          }));
          emit('warn', { error: errMsg, to: contact.email });
          if (systemicFails >= SYSTEMIC_FAIL_LIMIT && !pauseForFailures) {
            pauseForFailures = `Paused after ${systemicFails} consecutive send failures. Last error: ${errMsg}`;
          }
        }
        emit('progress', {
          sent: sentCount, failed: failCount, total,
          pct: total ? Math.round(((sentCount + failCount) / total) * 100) : 0,
          lastError: result.success ? undefined : result.error,
          batch: batchNumberFor(sentCount + failCount), totalBatches: numBatches,
        });
      }

      for (const [accId, n] of perAccountOk) {
        writes.push((async () => {
          const { error } = await db.rpc('increment_account_sent', { aid: accId, n });
          if (error) {
            // RPC not installed yet → fall back to writing the in-memory running total.
            await db.from('email_accounts').update({ sent_today: rotator.getSentToday(accId) }).eq('id', accId);
          }
        })());
      }
      await Promise.all(writes);

      if (pauseForFailures) {
        await setStatusIfSending({ status: 'paused', pause_reason: 'failures' });
        await refreshCampaignStats(db, campaignId);
        emit('done', { success: false, sent: sentCount, failed: failCount, total, paused: true, message: pauseForFailures });
        return { ok: false, stopped: true, reason: 'paused', message: pauseForFailures, sent: sentCount, failed: failCount, total };
      }

      // SES asked us to slow down: back off before the next wave.
      if (throttled > 0) await sleep(1500);
    }

    // Heartbeat: keep the lock alive during long runs AND notice if the campaign was paused /
    // cancelled while we were sending (the update only matches while status is still 'sending').
    const lockUntil = new Date(Date.now() + LOCK_TTL_MS).toISOString();
    const heartbeat = db.from('campaigns').update({ processing_lock_at: lockUntil })
      .eq('id', campaignId).eq('status', 'sending').select('id');

    // Pace to ~1 wave/sec so combined throughput matches the accounts' real rate limit.
    const elapsed = Date.now() - waveStart;
    if (elapsed < 1000) await sleep(1000 - elapsed);

    const { data: hb } = await heartbeat;
    if (!hb || hb.length === 0) { stoppedExternally = true; break; }

    // Keep the on-screen counters moving during long runs (cheap: one SQL UPDATE).
    if (++wavesSinceCheck >= 15) { wavesSinceCheck = 0; await refreshCampaignStats(db, campaignId); }
  }

  await refreshCampaignStats(db, campaignId);

  if (stoppedExternally) {
    const message = 'Campaign was paused or cancelled while sending.';
    emit('done', { success: true, sent: sentCount, failed: failCount, total, paused: true, message });
    return { ok: true, stopped: true, reason: 'paused', message, sent: sentCount, failed: failCount, total };
  }

  // Finished only when nothing is left queued AND no failed send has retries left.
  // (The old code compared against a "sent" counter that excluded opened / delivered /
  // bounced rows, so it never reached zero and the campaign — and the sequence behind
  // it — stayed 'sending' for ever.)
  const remaining = await countPending();
  if (batchStoppedEarly || remaining > 0) {
    const message = `Sent ${sentCount} of ${total} so far - continuing...`;
    emit('chunk', { sent: sentCount, failed: failCount, total, pct: total ? Math.round(((sentCount + failCount) / total) * 100) : 0, message, batch: batchNumberFor(sentCount + failCount), totalBatches: numBatches });
    return { ok: true, stopped: false, reason: 'chunk_budget', message, sent: sentCount, failed: failCount, total };
  }

  return finalize();
}

// How long a lock is held before it's considered stale and up for grabs again. The running
// worker renews it after every wave (heartbeat above), so this only has to outlive ONE wave
// (a few seconds, up to the 20s SMTP timeout) — but a worker that died without releasing it
// still frees the campaign within 2 minutes.
const LOCK_TTL_MS = 120_000;

/**
 * Takes a short, self-expiring lock on the campaign row (campaigns.processing_lock_at)
 * before doing any work, so two invocations (cron tick + browser loop, retried request…)
 * can never send the same campaign at the same time and double-mail people.
 */
export async function processCampaignChunk(
  campaignId: string,
  teamId: string,
  emit: ChunkEmitter = () => {},
  opts: ChunkOptions = {},
): Promise<ChunkOutcome> {
  const db = createServerClient();
  const nowIso = new Date().toISOString();
  const lockUntilIso = new Date(Date.now() + LOCK_TTL_MS).toISOString();

  const { data: locked, error: lockErr } = await db
    .from('campaigns')
    .update({ processing_lock_at: lockUntilIso })
    .eq('id', campaignId)
    .eq('team_id', teamId)
    .or(`processing_lock_at.is.null,processing_lock_at.lt.${nowIso}`)
    .select('id');

  if (lockErr) {
    emit('error', { error: `Failed to acquire campaign lock: ${lockErr.message}` });
    return { ok: false, stopped: true, reason: 'error', message: lockErr.message, sent: 0, failed: 0, total: 0 };
  }

  if (!locked || locked.length === 0) {
    // Another invocation is already working this campaign right now. Back off.
    const { data: c } = await db.from('campaigns').select('sent_count, total_recipients').eq('id', campaignId).maybeSingle();
    return {
      ok: true, stopped: false, reason: 'chunk_budget',
      message: 'Campaign is already being processed by another worker — will retry.',
      sent: c?.sent_count ?? 0, failed: 0, total: c?.total_recipients ?? 0,
    };
  }

  try {
    return await processCampaignChunkLocked(campaignId, teamId, emit, opts.budgetMs ?? DEFAULT_BATCH_TIME_BUDGET_MS);
  } finally {
    await db.from('campaigns').update({ processing_lock_at: null }).eq('id', campaignId).eq('team_id', teamId);
  }
}
