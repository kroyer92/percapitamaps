// The render worker's HTTP API (called by the n8n workflows) plus the Telegram bot.
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { config } from './config.js';
import { applySchema, one, q } from './db.js';
import { queue } from './lib/queue.js';
import { deletionResult, mapFixSweep, n8nInstalled, pendingDeletions, replacementUploaded, tick as replaceTick } from './replace.js';
import { queuePinned } from './pinned.js';
import { queueHotSeeds } from './hot.js';
import { pendingReschedules, rescheduleResult, rescheduleWatch } from './reschedule.js';
import { produceOne, cleanupOldRenders, requeueTiedRejects, resendLostPreviews, redoLongHookFails, redoTruePeakFails, redoSpellingFails } from './produce.js';
import { discover } from './discover.js';
import { instagramDue, linkVideo, igTokenSweep, igNetSweep } from './publish.js';
import { dueSnapshots, storeChannel, storeSnapshot, weeklyReport } from './analytics.js';
import { startBot } from './bot.js';
import { alert, say, esc } from './telegram.js';
import { run } from './lib/proc.js';
import * as office from './activity.js';
import { studio } from './studio.js';
import { commentsWatchdog, runCommentsCheck } from './comments.js';
import { pendingShortLinks, shortLinkResult, shortLinkWatch } from './longform/links.js';
import { linkLongform, longformThumbFailed, makeLongform, retryStuckUploads, sendRelatedWhenPublic, weeklyDue } from './longform/make.js';
import { nationSite, nationHousekeeping } from './nation/site.js';
import { nationTick } from './nation/make.js';

const app = express();
app.use(express.json({ limit: '5mb' }));

app.get('/health', async (_req, res) => {
  const db = await one('SELECT 1 AS ok').then(() => true, () => false);
  res.json({ ok: db, db, queue: queue.status() });
});

// WF2: queue production. Answers at once; previews and errors arrive in Telegram.
app.post('/produce', (req, res) => {
  const batch = Math.min(10, Math.max(1, Number(req.body?.batch ?? req.query.batch ?? 1)));
  for (let i = 0; i < batch; i++) queue.add('produce', async () => { await produceOne(); });
  res.status(202).json({ queued: batch, queue: queue.status() });
});

// WF1: find new topics.
app.post('/discover', (_req, res) => {
  queue.add('discover', async () => {
    try {
      const r = await office.track('scout', 'Reading Wikipedia, Reddit and YouTube search for trends', discover, (r) => `Found ${r.inserted} new topic${r.inserted === 1 ? '' : 's'} in ${r.signals} trend signals`);
      console.log(`[discover] ${r.signals} signals, ${r.inserted} new topics, ${r.skipped.length} skipped`);
    } catch (e: any) {
      console.error("[discover] failed:", e.message);
      await alert(`WF1 Discover failed: ${e.message}`);
    }
  });
  res.status(202).json({ queued: true });
});

// WF4: post due Reels to Instagram.
app.post('/instagram/run', async (_req, res) => {
  res.status(202).json({ started: true });
  let r;
  try {
    r = await instagramDue();
  } catch (e: any) {
    return alert(`WF4 Instagram failed: ${e.message}`);
  }
  // A Telegram hiccup on the "posted" message is not an Instagram failure (19 Dec 2026: the Reel was
  // fine, the message after it got ECONNRESET and the alert blamed Instagram).
  if (r.posted.length) await say(`📸 Posted to Instagram: ${r.posted.map((id) => `#${id}`).join(', ')}`).catch((e) => console.error('[telegram] posted notice failed', e));
  if (r.failed.length) await alert(`Instagram failed: ${r.failed.join('; ')}`);
});

// WF3 (after the API audit): n8n uploaded the video and reports its id.
app.post('/jobs/:id/youtube', async (req, res) => {
  const videoId = String(req.body?.video_id ?? '');
  if (!videoId) return res.status(400).json({ error: 'video_id missing' });
  // Long-form videos come back as "L<n>".
  const lf = /^L(\d+)$/i.exec(req.params.id);
  if (lf) {
    await say(await linkLongform(Number(lf[1]), `https://youtu.be/${videoId}`, true));
    return res.json({ ok: true });
  }
  const id = Number(req.params.id);
  // A replacement upload (replace.ts) gets its own message once the old video is deleted.
  if (await replacementUploaded(id, videoId)) return res.json({ ok: true });
  const msg = await linkVideo(id, videoId);
  await say(`${msg}\nPin the comment once it's live.`);
  res.json({ ok: true });
});

// WF3 could not set the long-form's thumbnail (YouTube refused it, or the download failed).
app.post('/jobs/:id/thumbnail-failed', async (req, res) => {
  const lf = /^L(\d+)$/i.exec(req.params.id);
  if (lf) await longformThumbFailed(Number(lf[1]), String(req.body?.video_id ?? ''));
  res.json({ ok: true });
});

app.get('/jobs/:id', async (req, res) => {
  const job = await one('SELECT id, status, format, packaging, qa, youtube_video_id, slot_at FROM jobs WHERE id = $1', [Number(req.params.id)]);
  if (!job) return res.status(404).json({ error: 'not found' });
  res.json(job);
});

// WF8: Shorts moved back a slot for a pinned Short, whose YouTube time still has to change.
app.get('/youtube/reschedules', async (_req, res) => res.json(await pendingReschedules()));
app.post('/youtube/reschedules/:id', async (req, res) => {
  await rescheduleResult(Number(req.params.id), { ok: !!req.body?.ok, detail: req.body?.detail ? String(req.body.detail).slice(0, 400) : undefined });
  res.json({ ok: true });
});
// WF9: Shorts that get a link to the weekly long-form in their description (longform/links.ts).
app.get('/youtube/shortlinks', async (_req, res) => res.json(await pendingShortLinks()));
app.post('/youtube/shortlinks/:id', async (req, res) => {
  await shortLinkResult(Number(req.params.id), { ok: !!req.body?.ok, detail: req.body?.detail ? String(req.body.detail).slice(0, 400) : undefined });
  res.json({ ok: true });
});
// The server's delete step (tools/autodeploy/youtube-delete.py): which old scheduled videos to
// delete now that their replacement is uploaded, and how it went.
app.get('/youtube/deletions', async (_req, res) => res.json(await pendingDeletions()));
app.post('/youtube/deletions/:id', async (req, res) => {
  await deletionResult(Number(req.params.id), { ok: !!req.body?.ok, detail: req.body?.detail ? String(req.body.detail).slice(0, 400) : undefined });
  res.json({ ok: true });
});

// autodeploy.sh installed workflows from n8n/workflows/auto/.
app.post('/n8n/installed', async (req, res) => {
  await n8nInstalled(Array.isArray(req.body?.workflows) ? req.body.workflows.map(String) : []);
  res.json({ ok: true });
});

// WF5: analytics.
app.get('/analytics/due', async (_req, res) => res.json(await dueSnapshots()));
app.post('/analytics/snapshot', async (req, res) => {
  await storeSnapshot(req.body);
  res.json({ ok: true });
});
app.post('/analytics/channel', async (req, res) => {
  await storeChannel(req.body);
  res.json({ ok: true });
});
app.post('/report/weekly', async (_req, res) => res.json({ text: await weeklyReport() }));

// WF6: new viewer comments. Answers at once; the drafts arrive in Telegram. Runs beside the render
// lane (comments use Gemini/Groq since PR #58, not the VPS model), one check at a time.
app.post('/comments/youtube', (req, res) => {
  const body = req.body ?? {};
  const state = runCommentsCheck(body);
  res.status(202).json({ queued: true, state, threads: Array.isArray(body.threads) ? body.threads.length : 0 });
});

// The office page (Caddy puts it at STUDIO_DOMAIN behind a password).
app.use('/studio', studio);

// Per Capita Nation's passport page (Caddy publishes only /nation at NATION_DOMAIN, see the README).
app.use('/nation', nationSite);

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(500).json({ error: String(err?.message ?? err) });
});

// Nightly housekeeping at about 03:30 UTC: old renders, stale media copies, disk space.
async function housekeeping() {
  try {
    await cleanupOldRenders();
    await nationHousekeeping();
    for (const sub of ['yt', 'ig']) {
      const dir = path.join(config.mediaDir, sub);
      for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
        const st = await fs.stat(path.join(dir, f));
        if (Date.now() - st.mtimeMs > 3 * 86_400_000) await fs.rm(path.join(dir, f), { force: true });
      }
    }
    // Long-form copies stay downloadable for 14 days, the renders themselves for 30.
    for (const f of await fs.readdir(path.join(config.mediaDir, 'longform')).catch(() => [] as string[])) {
      const st = await fs.stat(path.join(config.mediaDir, 'longform', f));
      if (Date.now() - st.mtimeMs > 14 * 86_400_000) await fs.rm(path.join(config.mediaDir, 'longform', f), { force: true });
    }
    for (const f of await fs.readdir(config.rendersDir).catch(() => [] as string[])) {
      if (!f.startsWith('longform-')) continue;
      const st = await fs.stat(path.join(config.rendersDir, f));
      if (Date.now() - st.mtimeMs > 30 * 86_400_000) await fs.rm(path.join(config.rendersDir, f), { force: true });
    }
    const { stdout } = await run('df', ['-P', config.rendersDir]);
    const used = Number(stdout.trim().split('\n').pop()!.split(/\s+/)[4].replace('%', ''));
    if (used > 80) await alert(`Disk is ${used}% full on the server.`);
  } catch (e: any) {
    console.error('[housekeeping]', e);
  }
}
let lastHousekeeping = '';
setInterval(() => {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  if (now.getUTCHours() === 3 && now.getUTCMinutes() >= 30 && lastHousekeeping !== day) {
    lastHousekeeping = day;
    void housekeeping();
  }
}, 60_000);

// The weekly long-form video: Saturday evening, in the same work lane as the Shorts (longform/make.ts).
let longformQueued = '';
setInterval(async () => {
  // A long-form upload that never reported back is sent to WF3 again (longform/make.ts).
  await retryStuckUploads().catch((e) => console.error('[longform] upload retry', e.message));
  await sendRelatedWhenPublic().catch((e) => console.error('[longform] related list', e.message));
  await shortLinkWatch().catch((e) => console.error('[longform] short links', e.message));
  // A Short rejected over the old "last place" wording for tied countries is made again (produce.ts).
  await requeueTiedRejects().catch((e) => console.error('[requeue tied]', e.message));
  const day = new Date().toISOString().slice(0, 10);
  if (longformQueued === day) return;
  try {
    if (await weeklyDue()) {
      longformQueued = day;
      queue.add('long-form video', async () => { await makeLongform(); });
    }
  } catch (e: any) {
    console.error('[longform] weekly check', e.message);
  }
}, 10 * 60_000);

// Instagram comments even when WF6 is down, and a daily note while it stays down (comments.ts).
setInterval(() => { commentsWatchdog().catch((e) => console.error('[comments watchdog]', e.message)); }, 15 * 60_000);

// Scheduled Shorts being swapped for a new render (replace.ts).
setInterval(() => { replaceTick().catch((e) => console.error('[replace]', e.message)); }, 2 * 60_000);
setInterval(() => { rescheduleWatch().catch((e) => console.error('[reschedule]', e.message)); }, 2 * 60_000);

// Per Capita Nation: the daily census when it's due, and the episode's approval before its slot.
setInterval(() => { nationTick().catch((e) => console.error('[nation]', e.message)); }, 2 * 60_000);

// Jobs that were mid-production when the worker restarted would otherwise hang forever.
async function recoverInterrupted() {
  await q(`UPDATE longforms SET status = 'failed', error = 'worker restarted', updated_at = now() WHERE status = 'making'`);
  const stuck = await q<{ id: number; topic_id: number }>(`UPDATE jobs SET status = 'render_failed', error = 'worker restarted', updated_at = now() WHERE status IN ('producing','rendering') RETURNING id, topic_id`);
  for (const s of stuck) await q(`UPDATE topics SET status = 'idea' WHERE id = $1 AND status = 'producing'`, [s.topic_id]);
  if (stuck.length) await alert(`The worker restarted while making ${stuck.map((s) => `#${s.id}`).join(', ')}. Those topics are back in the queue.`);
}

app.listen(config.port, async () => {
  console.log(`render-worker listening on ${config.port}`);
  await applySchema().catch((e) => console.error('[schema]', e.message));
  await recoverInterrupted().catch((e) => console.error('[recover]', e));
  void startBot();
  // Once per map version: swap scheduled Shorts and previews rendered with the old maps.
  await mapFixSweep().catch((e) => console.error('[map fix]', e.message));
  void replaceTick().catch((e) => console.error('[replace]', e.message));
  await say(`🟢 Render worker started. Send /status any time. ${esc(config.channelName)}`).catch(() => undefined);
  // Previews Telegram refused over the caption's HTML before that was fixed (job #84).
  await resendLostPreviews().catch((e) => console.error('[resend previews]', e.message));
  // Videos stopped by a hook over the word limit before that self-repaired (job #87).
  await redoLongHookFails().catch((e) => console.error('[redo long hooks]', e.message));
  // Videos stopped by the QA gate on true peak before the mix limited it itself (job #88).
  await redoTruePeakFails().catch((e) => console.error('[redo true peak]', e.message));
  // Videos stopped by the speech check reading "tons"/"C02" as wrong words (job #136).
  await redoSpellingFails().catch((e) => console.error('[redo spelling]', e.message));
  // Instagram posts marked failed after the 25 Nov security check retry once a token works (#97).
  await igTokenSweep().catch((e) => console.error('[ig token sweep]', e.message));
  // Reels that failed on a passing network error in the last 2 days go back in line (19 Dec 2026).
  await igNetSweep().catch((e) => console.error('[ig net sweep]', e.message));
  // Pinned news Shorts (data/pinned.ts, GTA VI on 25 Nov 2026): queued at the front and made now.
  await queuePinned().catch((e) => console.error('[pinned]', e.message));
  // The argue-about slot's first topics (data/hot.ts): queued once, made in normal turns.
  await queueHotSeeds().catch((e) => console.error('[hot]', e.message));
});
