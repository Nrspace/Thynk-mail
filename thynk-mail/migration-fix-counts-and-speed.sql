-- ============================================================================
-- Fixes: wrong Sent / Open / Click / Bounce counts, sequences that never finish,
-- slow sending.  Run ONCE in Supabase -> SQL Editor BEFORE deploying this build.
-- Safe to re-run.
-- ============================================================================

-- 1. Retry bookkeeping. A send that failed used to be retried forever (every
--    tick), which kept the campaign in 'sending' for ever and so blocked the
--    next sequence step. Now a failed send is retried at most 3 times.
ALTER TABLE send_logs ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;

-- 1b. ROOT CAUSE of "bounces/deliveries/opens from Amazon SES never show up": send_logs.message_id was
--     stored as "<id@email.amazonses.com>" but SES events carry the bare "id", so the SNS webhook never
--     matched a row. New sends store the bare id; this converts the rows already in the table.
UPDATE send_logs
   SET message_id = split_part(regexp_replace(message_id, '^<|>$', '', 'g'), '@', 1)
 WHERE message_id LIKE '<%@%amazonses.com>';

-- 2. Hot-path indexes (counting by campaign + status / opened_at / sent_at).
CREATE INDEX IF NOT EXISTS idx_send_logs_campaign_status ON send_logs(campaign_id, status);
CREATE INDEX IF NOT EXISTS idx_send_logs_campaign_sent   ON send_logs(campaign_id) WHERE sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_send_logs_campaign_opened ON send_logs(campaign_id) WHERE opened_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_send_logs_campaign_click  ON send_logs(campaign_id) WHERE clicked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_send_logs_account_created ON send_logs(account_id, created_at);

-- 3. Single source of truth for campaign counters: they are always RE-COUNTED
--    from send_logs (unique recipients), never incremented. This removes the
--    drift caused by repeat opens, image-proxy re-fetches and the tracking
--    pixel + SES "Open" event both counting the same open.
CREATE OR REPLACE FUNCTION refresh_campaign_stats(cid UUID) RETURNS void AS $$
  UPDATE campaigns c SET
    sent_count   = s.sent,
    open_count   = s.opened,
    click_count  = s.clicked,
    bounce_count = s.bounced
  FROM (
    SELECT
      count(*) FILTER (WHERE sent_at IS NOT NULL)                                   AS sent,
      count(*) FILTER (WHERE opened_at IS NOT NULL OR clicked_at IS NOT NULL)       AS opened,
      count(*) FILTER (WHERE clicked_at IS NOT NULL)                                AS clicked,
      count(*) FILTER (WHERE status IN ('bounced','complained') OR bounced_at IS NOT NULL) AS bounced
    FROM send_logs WHERE campaign_id = cid
  ) s
  WHERE c.id = cid;
$$ LANGUAGE sql;

-- Same, for a list of campaigns (used by pages / cron to keep numbers fresh).
CREATE OR REPLACE FUNCTION refresh_campaign_stats_many(cids UUID[]) RETURNS void AS $$
  SELECT refresh_campaign_stats(x) FROM unnest(cids) AS x;
$$ LANGUAGE sql;

-- 4. Atomic per-account daily counter (the old code overwrote sent_today with a
--    stale absolute number, so two campaigns on one account clobbered each other).
CREATE OR REPLACE FUNCTION increment_account_sent(aid UUID, n INTEGER) RETURNS void AS $$
  UPDATE email_accounts SET sent_today = COALESCE(sent_today, 0) + n WHERE id = aid;
$$ LANGUAGE sql;

-- 5. Click implies open: back-fill opened_at for logs that were clicked but whose
--    pixel was blocked, so they are counted as opened everywhere.
UPDATE send_logs SET opened_at = clicked_at WHERE clicked_at IS NOT NULL AND opened_at IS NULL;

-- 6. Rows that were actually sent but have no sent_at (very old rows) -> derive it.
UPDATE send_logs SET sent_at = COALESCE(delivered_at, opened_at, bounced_at, created_at)
 WHERE sent_at IS NULL AND status IN ('sent','delivered','opened','clicked','bounced','complained');

-- 7. Failed rows that were already retried by the old code get one attempt on record.
UPDATE send_logs SET attempts = 1 WHERE status = 'failed' AND attempts = 0;

-- 8. Re-count EVERY existing campaign once so the numbers you see today are corrected.
SELECT refresh_campaign_stats(id) FROM campaigns;

-- 9. Un-stick campaigns that have nothing left to send but are still 'sending'
--    (this is what froze sequences at Email 1). The app will finish them on the
--    next tick anyway; this just does it immediately.
UPDATE campaigns c SET status = 'sent', sent_at = COALESCE(c.sent_at, now()), processing_lock_at = NULL
 WHERE c.status = 'sending'
   AND EXISTS (SELECT 1 FROM send_logs WHERE campaign_id = c.id)
   AND EXISTS (SELECT 1 FROM send_logs WHERE campaign_id = c.id AND sent_at IS NOT NULL)
   AND NOT EXISTS (SELECT 1 FROM send_logs WHERE campaign_id = c.id AND status = 'queued')
   AND NOT EXISTS (SELECT 1 FROM send_logs WHERE campaign_id = c.id AND status = 'failed' AND attempts < 3);

-- 10. One aggregate query for Dashboard + Reports (day x account buckets), so those pages count
--     exactly like the campaign counters: unique recipients, sent = sent_at, opened = opened/clicked.
CREATE OR REPLACE FUNCTION reports_summary(p_team UUID, p_since TIMESTAMPTZ, p_until TIMESTAMPTZ)
RETURNS TABLE (
  day DATE, account_id UUID,
  sent BIGINT, delivered BIGINT, opened BIGINT, clicked BIGINT,
  bounced BIGINT, failed BIGINT, unsubscribed BIGINT
) LANGUAGE sql STABLE AS $$
  SELECT
    (COALESCE(l.sent_at, l.created_at) AT TIME ZONE 'UTC')::date AS day,
    l.account_id,
    count(*) FILTER (WHERE l.sent_at IS NOT NULL),
    count(*) FILTER (WHERE l.sent_at IS NOT NULL AND l.status NOT IN ('bounced','complained')),
    count(*) FILTER (WHERE l.opened_at IS NOT NULL OR l.clicked_at IS NOT NULL),
    count(*) FILTER (WHERE l.clicked_at IS NOT NULL),
    count(*) FILTER (WHERE l.status IN ('bounced','complained') OR l.bounced_at IS NOT NULL),
    count(*) FILTER (WHERE l.status = 'failed'),
    count(*) FILTER (WHERE l.status = 'unsubscribed')
  FROM send_logs l
  JOIN campaigns c ON c.id = l.campaign_id
  WHERE c.team_id = p_team
    AND l.status <> 'queued'
    AND COALESCE(l.sent_at, l.created_at) >= p_since
    AND COALESCE(l.sent_at, l.created_at) <= p_until
  GROUP BY 1, 2
$$;
