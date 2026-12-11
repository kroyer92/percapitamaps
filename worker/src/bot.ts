// The Telegram bot: buttons on previews plus a few commands. Long-polls Telegram, so it
// needs no webhook and doesn't clash with n8n.
import { KEY_STEPS, lastScan, researchKey, setResearchKey } from './scan.js';
import { config, isNation } from './config.js';
import { one, q, getSetting, setSetting } from './db.js';
import { tg, say, esc } from './telegram.js';
import { queue } from './lib/queue.js';
import { produceOne, swapHook, type JobRow } from './produce.js';
import { approve, linkVideo, parseVideoId, setIgToken, instagramDue } from './publish.js';
import { queueFollowup } from './followups.js';
import { requestReplacement } from './replace.js';
import { fmtIn } from './lib/time.js';
import { commentsStatus } from './comments.js';
import { setTune } from './tune.js';
import { approveLongform, linkLongform, makeLongform, rejectLongform } from './longform/make.js';
import { THEMES } from './longform/themes.js';
import { setLongformStyle, type LongStyle } from './longform/score.js';
import { nationCommand } from './nation/make.js';
import { applyOpening, openingKeyboard, openingTest, videosOverview } from './analytics.js';

const HELP = [
  '<b>Per Capita Maps Studio</b>',
  'Buttons on each preview: ✅ Approve, ❌ Reject, Hook 1–5 (re-render with that opening line).',
  '',
  '/link &lt;job&gt; &lt;url&gt; – connect an uploaded video to its job (long-form: /link L1 &lt;url&gt;)',
  '/longform [theme] [game|classic] – make the long-form video now (it also runs by itself every Saturday evening; game or classic picks the style for this one)',
  '/replace &lt;job&gt; – swap a scheduled Short for a new render with the current code (same time; the old one is deleted)',
  '/followup &lt;job or video URL&gt; – queue 2 related videos (winners get theirs automatically)',
  '/produce [n] – make n videos now (default 1)',
  '/videos – every recent video, its link and its scorecards',
  '/tune [on|off|reset] – see or undo the weekly hook/length auto-tuning',
  '/opening – how the Map Reveal opening test is going, and whether it can be read yet',
  '/nation [test|make|remove n] – Per Capita Nation: citizens, vote, the daily episode',
  '/igtoken &lt;token&gt; – put in a new Instagram token (the bot checks it, deletes your message and posts what waits)',
  '/ytkey &lt;key&gt; – the free YouTube key for the weekly scan of winning map Shorts (checked, then your message is deleted)',
  '/status – queue, waiting approvals and next slots',
  '/help – this list',
].join('\n');

async function jobFromRef(ref: string): Promise<number | undefined> {
  if (/^\d+$/.test(ref)) return Number(ref);
  const vid = parseVideoId(ref);
  if (!vid) return undefined;
  return (await one<{ id: number }>('SELECT id FROM jobs WHERE youtube_video_id = $1', [vid]))?.id;
}

async function status(): Promise<string> {
  const counts = await q<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM jobs GROUP BY status ORDER BY status`);
  const ideas = await one<{ n: number }>(`SELECT count(*)::int AS n FROM topics WHERE status = 'idea'`);
  const hot = await one<{ n: number }>(`SELECT count(*)::int AS n FROM topics WHERE status = 'idea' AND source = 'hot'`);
  const scan = await lastScan();
  const slots = await q<{ id: number; slot_at: Date }>(`SELECT id, slot_at FROM jobs WHERE status IN ('approved','published') AND slot_at > now() ORDER BY slot_at LIMIT 5`);
  const qs = queue.status();
  return [
    '<b>Status</b>',
    `Jobs: ${counts.map((c) => `${c.status} ${c.n}`).join(', ') || 'none yet'}`,
    `Topic ideas waiting: ${ideas?.n ?? 0} (argue-about slot: ${hot?.n ?? 0})`,
    `Winner scan: ${scan?.winners?.length ? `${scan.winners.length} winning map Shorts found ${fmtIn(new Date(scan.at), config.localTz)}` : (await researchKey()) ? 'runs with the next idea search' : 'off until you send /ytkey'}`,
    `Working on: ${qs.running.join(', ') || 'nothing'}${qs.waiting.length ? ` (then ${qs.waiting.join(', ')})` : ''}`,
    await commentsStatus(config.localTz, fmtIn),
    `Upcoming slots: ${slots.map((s) => `#${s.id} ${fmtIn(new Date(s.slot_at), config.localTz)}`).join(', ') || 'none booked'}`,
  ].join('\n');
}

// After a new token: post what waited, and say how it went.
async function instagramNow(): Promise<void> {
  try {
    const r = await instagramDue();
    if (r.posted.length) await say(`📸 Posted to Instagram: ${r.posted.map((id) => `#${id}`).join(', ')}`);
    if (r.failed.length) await say(`⚠️ Instagram failed: ${esc(r.failed.join('; '))}`);
    if (!r.posted.length && !r.failed.length && !r.skipped) await say('📸 Instagram is working. Nothing is due right now; the next Reel goes up on schedule.');
  } catch (e: any) {
    await say(`⚠️ Instagram run failed: ${esc(String(e.message ?? e))}`);
  }
}

async function onMessage(text: string, messageId?: number): Promise<void> {
  // A token pasted on its own (Instagram tokens start with IG) counts as /igtoken.
  if (/^IG[A-Za-z0-9_-]{80,}$/.test(text.trim())) text = `/igtoken ${text.trim()}`;
  const [cmdRaw, ...args] = text.trim().split(/\s+/);
  const cmd = cmdRaw.toLowerCase().replace(/@.*$/, '');
  switch (cmd) {
    case '/start':
    case '/help':
      await say(HELP);
      return;
    case '/status':
      await say(await status());
      return;
    case '/igtoken': {
      // The token should not stay in the chat history.
      if (messageId) await tg('deleteMessage', { chat_id: config.telegramChatId, message_id: messageId }).catch(() => undefined);
      if (!args[0]) { await say('Use it like this: <code>/igtoken PASTE_TOKEN</code>'); return; }
      const reply = await setIgToken(args.join(''));
      await say(reply);
      if (reply.startsWith('✅')) void instagramNow();
      return;
    }
    case '/ytkey': {
      if (messageId) await tg('deleteMessage', { chat_id: config.telegramChatId, message_id: messageId }).catch(() => undefined);
      if (!args[0]) { await say(KEY_STEPS); return; }
      await say(await setResearchKey(args.join('')));
      return;
    }
    case '/produce': {
      const n = Math.min(10, Math.max(1, Number(args[0]) || 1));
      for (let i = 0; i < n; i++) queue.add('produce', async () => { await produceOne(); });
      await say(`🎬 Queued ${n} video${n > 1 ? 's' : ''}. Each takes about 10–20 minutes; previews arrive here.`);
      return;
    }
    case '/longform': {
      const words = args.map((a) => a.toLowerCase());
      const style = words.find((w): w is LongStyle => w === 'game' || w === 'classic');
      const theme = words.find((w) => w !== style) ?? '';
      if (theme && !THEMES.some((t) => t.key === theme)) { await say(`Themes: ${THEMES.map((t) => t.key).join(', ')}. Or just /longform and the Shorts' views pick one. Add game or classic to pick the style for this one.`); return; }
      const ahead = queue.add('long-form video', async () => { await makeLongform({ theme: theme || undefined, style }); });
      await say(`🎞 Long-form queued${ahead > 1 ? ` behind ${ahead - 1} other job${ahead > 2 ? 's' : ''}` : ''}. It takes about an hour; it arrives here when it's done.`);
      return;
    }
    case '/link': {
      const lf = /^L(\d+)$/i.exec(args[0] ?? '');
      if (lf) {
        if (!args[1] || !parseVideoId(args[1])) { await say('Use it like this: <code>/link L1 https://youtu.be/abc123DEF45</code>'); return; }
        await say(await linkLongform(Number(lf[1]), args[1]));
        return;
      }
      const id = Number(args[0]);
      const vid = args[1] ? parseVideoId(args[1]) : undefined;
      if (!id || !vid) { await say('Use it like this: <code>/link 12 https://youtube.com/shorts/abc123DEF45</code>'); return; }
      await say(await linkVideo(id, vid, args[1]));
      return;
    }
    case '/followup': {
      const id = args[0] ? await jobFromRef(args[0]) : undefined;
      if (!id) { await say('Use it like this: <code>/followup 12</code> or <code>/followup https://youtube.com/shorts/…</code>'); return; }
      await queueFollowup(id);
      return;
    }
    case '/replace': {
      const id = args[0] ? await jobFromRef(args[0]) : undefined;
      if (!id) { await say('Use it like this: <code>/replace 74</code>'); return; }
      await say(await requestReplacement(id, 'Re-rendered with the current code (asked for in Telegram).'));
      return;
    }
    case '/nation':
      await say(await nationCommand(args));
      return;
    case '/videos':
      await say(await videosOverview());
      return;
    case '/tune':
      await say(await setTune((args[0] ?? '').toLowerCase()));
      return;
    case '/opening':
    {
      const t = await openingTest();
      await say(['<b>Map Reveal opening test</b> · rank strip vs classic, stayed at 72 h', ...t.lines.map(esc)].join('\n'), openingKeyboard(t));
    }
      return;
    default:
      if (text.startsWith('/')) await say(HELP);
  }
}

async function onCallback(cb: any): Promise<void> {
  const [kind, idRaw, arg] = String(cb.data ?? '').split(':');
  const id = Number(idRaw);
  await tg('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => undefined);
  if (kind === 'op' && (arg === 'rank_strip' || arg === 'classic')) {
    await tg('editMessageReplyMarkup', { chat_id: config.telegramChatId, message_id: cb.message?.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
    await say(await applyOpening(arg));
    return;
  }
  if (kind === 'ls' && (arg === 'game' || arg === 'classic')) {
    await tg('editMessageReplyMarkup', { chat_id: config.telegramChatId, message_id: cb.message?.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
    await say(await setLongformStyle(arg));
    return;
  }
  if (kind === 'la' || kind === 'lr') {
    await tg('editMessageReplyMarkup', { chat_id: config.telegramChatId, message_id: cb.message?.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
    if (kind === 'la') await approveLongform(id);
    else await rejectLongform(id);
    return;
  }
  const job = await one<JobRow>('SELECT * FROM jobs WHERE id = $1', [id]);
  if (!job) return;
  const clearButtons = () => tg('editMessageReplyMarkup', { chat_id: config.telegramChatId, message_id: cb.message?.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
  if (kind === 'ap') {
    await clearButtons();
    await approve(id);
  } else if (kind === 'rj') {
    if (job.status !== 'awaiting_approval') { await say(`#${id} is already ${job.status}.`); return; }
    await clearButtons();
    await q(`UPDATE jobs SET status = 'rejected', updated_at = now() WHERE id = $1`, [id]);
    if (job.topic_id) await q(`UPDATE topics SET status = 'skipped' WHERE id = $1`, [job.topic_id]);
    await say(`❌ Rejected #${id}.${isNation(job.format) ? ' Nothing goes up today. Send /nation make to make it again.' : ''}`);
  } else if (kind === 'fu') {
    await clearButtons();
    await queueFollowup(id);
  } else if (kind === 'hk') {
    if (job.status !== 'awaiting_approval') { await say(`#${id} is already ${job.status}.`); return; }
    await clearButtons();
    queue.add(`hook swap #${id}`, () => swapHook(id, Number(arg)));
  }
}

export async function startBot(): Promise<void> {
  if (!config.telegramToken || !config.telegramChatId || config.telegramToken.startsWith('PASTE_')) {
    console.warn('[bot] TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set; the bot is off.');
    return;
  }
  // A webhook would block long polling; make sure none is set.
  await tg('deleteWebhook', {}).catch(() => undefined);
  await tg('setMyCommands', {
    commands: [
      { command: 'status', description: 'Queue, approvals and next slots' },
      { command: 'produce', description: 'Make videos now: /produce 2' },
      { command: 'link', description: 'Connect an upload: /link 12 <url>' },
      { command: 'followup', description: 'Two related videos for a winner' },
      { command: 'videos', description: 'Recent videos and their scorecards' },
      { command: 'tune', description: 'See or undo auto-tuning: /tune off' },
      { command: 'longform', description: 'Make the long-form video now' },
      { command: 'opening', description: 'Map Reveal opening test: can it be read yet?' },
      { command: 'nation', description: 'Per Capita Nation: citizens, vote, episode' },
      { command: 'igtoken', description: 'New Instagram token: /igtoken <token>' },
      { command: 'ytkey', description: 'YouTube key for the winner scan: /ytkey <key>' },
      { command: 'help', description: 'All commands' },
    ],
  }).catch(() => undefined);
  let offset = (await getSetting<number>('telegram_offset').catch(() => undefined)) ?? 0;
  for (;;) {
    try {
      const updates = await tg<any[]>('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] }, 70_000);
      for (const u of updates) {
        offset = u.update_id + 1;
        await setSetting('telegram_offset', offset).catch(() => undefined);
        const chat = String(u.message?.chat?.id ?? u.callback_query?.message?.chat?.id ?? '');
        if (chat !== String(config.telegramChatId)) continue; // only you can control the bot
        try {
          if (u.callback_query) await onCallback(u.callback_query);
          else if (u.message?.text) await onMessage(u.message.text, u.message.message_id);
        } catch (e: any) {
          console.error('[bot]', e);
          await say(`⚠️ ${esc(String(e.message ?? e))}`).catch(() => undefined);
        }
      }
    } catch (e: any) {
      console.error('[bot] polling error', e.message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}
