// New viewer comments -> one Telegram message each, with the paste-ready reply (or "heart it").
// YouTube: WF6 reads the comment threads with n8n's YouTube credential every hour and posts them
// to /comments/youtube. Instagram: read here with the token WF4 already uses.
// Nothing is ever posted to YouTube or Instagram: Niko pastes the reply himself.
//
// Privacy (privacy.md): only the comment text goes out, to Gemini (Google) or, if that fails, Groq,
// with @handles and links masked. Never the commenter's name, id or channel. If both fail, the
// comment is sorted by fixed rules. Comment rows are deleted after 30 days.
import { config } from './config.js';
import { CATALOG } from './data/catalog.js';
import { one, q, getSetting, setSetting } from './db.js';
import type { Facts } from './facts.js';
import { chatCommentJson } from './llm.js';
import { ig, igToken, igTokenDead, IG_TOKEN_STEPS } from './publish.js';
import { alert, esc, say } from './telegram.js';
import { draftFor, maskForModel, modelPrompt, type Draft, type ModelView, type ThreadContext, type VideoText } from './comment-draft.js';
import type { Script } from './validate.js';
import * as office from './activity.js';

const MAX_PER_RUN = Number(process.env.COMMENTS_PER_RUN ?? 8);
const MAX_AGE_DAYS = 30;

export interface ViewerComment {
  platform: 'youtube' | 'instagram';
  id: string;
  video_id: string;          // YouTube video id or Instagram media id
  author: string;
  text: string;
  published_at: string;
  link: string;
  // Set when the comment answers one of our own replies (a conversation, not a new comment).
  thread?: ThreadContext;
}

interface JobLite { id: number; facts: Facts | null; packaging: { title?: string } | null; format: string; script: Script | null }

// ---------- YouTube (from WF6) ----------

interface YtComment { id: string; snippet: { videoId?: string; textOriginal?: string; textDisplay?: string; authorDisplayName?: string; authorChannelId?: { value?: string }; publishedAt: string; parentId?: string } }
interface YtThread { id: string; snippet: { videoId?: string; channelId?: string; topLevelComment: YtComment; totalReplyCount?: number }; replies?: { comments?: YtComment[] } }
export interface YtPayload { channel_id?: string; threads?: YtThread[]; replies?: YtComment[] }

// The comments nobody from the channel has answered yet. A channel reply answers the thread's top
// comment, and any earlier reply whose author it names (YouTube starts replies with "@handle").
export function unansweredYoutube(p: YtPayload): ViewerComment[] {
  const own = p.channel_id ?? '';
  const extra = new Map<string, YtComment[]>();
  for (const r of p.replies ?? []) {
    const parent = r.snippet.parentId ?? '';
    extra.set(parent, [...(extra.get(parent) ?? []), r]);
  }
  const out: ViewerComment[] = [];
  for (const t of p.threads ?? []) {
    const top = t.snippet.topLevelComment;
    const videoId = t.snippet.videoId ?? top.snippet.videoId ?? '';
    if (!videoId) continue; // a comment on the channel itself, not on a video
    const byId = new Map<string, YtComment>();
    for (const c of [...(t.replies?.comments ?? []), ...(extra.get(top.id) ?? [])]) byId.set(c.id, c);
    const replies = [...byId.values()];
    const isOwn = (c: YtComment) => !!own && c.snippet.authorChannelId?.value === own;
    const ownReplies = replies.filter(isOwn);
    const answered = (c: YtComment, isTop: boolean) => ownReplies.some((r) =>
      +new Date(r.snippet.publishedAt) > +new Date(c.snippet.publishedAt) &&
      ((isTop && !isOwn(top)) || (r.snippet.textOriginal ?? '').toLowerCase().includes((c.snippet.authorDisplayName ?? '\u0000').toLowerCase())));
    const candidates: [YtComment, boolean][] = [[top, true], ...replies.map((r): [YtComment, boolean] => [r, false])];
    for (const [c, isTop] of candidates) {
      if (isOwn(c) || answered(c, isTop)) continue;
      // A reply posted after one of ours is a follow-up to it (12 Dec 2026: "ok. Thanks. But being
      // 'only' 10th is still top of the pips!" got the same stats block we had already sent).
      const before = isTop ? [] : ownReplies.filter((r) => +new Date(r.snippet.publishedAt) < +new Date(c.snippet.publishedAt))
        .sort((a, b) => +new Date(b.snippet.publishedAt) - +new Date(a.snippet.publishedAt));
      const thread = before.length ? {
        ours: before[0].snippet.textOriginal ?? before[0].snippet.textDisplay ?? '',
        theirs: isOwn(top) ? undefined : (top.snippet.textOriginal ?? top.snippet.textDisplay ?? ''),
      } : undefined;
      out.push({
        platform: 'youtube',
        id: c.id,
        video_id: videoId,
        author: c.snippet.authorDisplayName ?? 'someone',
        text: c.snippet.textOriginal ?? c.snippet.textDisplay ?? '',
        published_at: c.snippet.publishedAt,
        link: `https://www.youtube.com/watch?v=${videoId}&lc=${c.id}`,
        ...(thread ? { thread } : {}),
      });
    }
  }
  return out;
}

// ---------- Instagram ----------

let igUsername: string | undefined;

// What the last check saw, for /status and the watchdog below (setting 'comments_last_run').
export interface CommentsRun { at: string; youtube: boolean; ig_reels: number; ig_read: number; ig_errors: number; ig_hidden?: number; unanswered: number; sent: number }
let igSeen = { reels: 0, read: 0, errors: 0, hidden: 0 };

// Pages of a list call (media, comments). One call used to stop at its first page, so a busy Reel's
// newer comments, or Reels past the first page, were never read and nobody heard about it.
const IG_MAX_PAGES = 5;
async function igPages(pathPart: string, params: Record<string, string>, stop?: (page: any[]) => boolean): Promise<any[]> {
  const all: any[] = [];
  let after: string | undefined;
  for (let i = 0; i < IG_MAX_PAGES; i++) {
    const res = await ig(pathPart, { ...params, ...(after ? { after } : {}) }, 'GET');
    const page: any[] = res.data ?? [];
    all.push(...page);
    after = res.paging?.next ? res.paging?.cursors?.after : undefined;
    if (!after || !page.length || stop?.(page)) break;
  }
  return all;
}

// Pure: how many comments Instagram says a Reel has (comments_count, replies included) that the
// comments list did not give us. Above 0 means Instagram holds some back from the app.
export function igHiddenCount(count: number | undefined, data: any[]): number {
  if (count === undefined || count === null || !isFinite(Number(count))) return 0;
  const seen = (data ?? []).reduce((n, c) => n + 1 + (c.replies?.data?.length ?? 0), 0);
  return Math.max(0, Number(count) - seen);
}

// Meta's answer when the token may not read comments ((#10) / (#200) / "permission").
export function igPermissionError(msg: string): boolean {
  return /\(#(10|200|190)\)|permission|scope|not authorized/i.test(msg);
}

export function igFixText(msg: string): string {
  if (igTokenDead(msg)) return `Instagram said: ${msg.slice(0, 200)}\n\n${IG_TOKEN_STEPS}`;
  if (!igPermissionError(msg)) return `Instagram said: ${msg.slice(0, 200)}`;
  return [
    'The Instagram token is not allowed to read comments (it lacks <code>instagram_business_manage_comments</code>).',
    'Fix, once: developers.facebook.com → your app → Instagram → API setup with Instagram login → add the permission <code>instagram_business_manage_comments</code> → Generate token for @PerCapitaMaps.',
    'Then paste it in this chat as <code>/igtoken PASTE_TOKEN</code>. No server login needed.',
  ].join('\n');
}

// Every Reel on the account from the last 30 days, not only the ones WF4 posted (a Reel posted
// by hand, or one WF4 marked failed that still went up, gets its comments read too). The jobs
// table is the fallback when the account's media list can't be read.
async function recentMedia(token: string): Promise<{ id: string; permalink?: string; count?: number }[]> {
  const byId = new Map<string, { id: string; permalink?: string; count?: number }>();
  const cutoff = Date.now() - MAX_AGE_DAYS * 86_400_000;
  try {
    // Newest first: stop once a page reaches past the 30 days.
    const list = await igPages(`${config.instagramUserId}/media`, { fields: 'id,permalink,timestamp,comments_count', limit: '50', access_token: token },
      (page) => page.some((m) => +new Date(m.timestamp) < cutoff));
    for (const m of list) {
      if (+new Date(m.timestamp) < cutoff) continue;
      byId.set(m.id, { id: m.id, permalink: m.permalink, count: m.comments_count });
    }
  } catch (e: any) {
    console.warn('[comments] Instagram media list failed, using the jobs table:', e.message);
  }
  const jobs = await q<{ ig_media_id: string }>(
    `SELECT ig_media_id FROM jobs WHERE ig_media_id IS NOT NULL AND ig_due_at > now() - interval '${MAX_AGE_DAYS} days'`);
  for (const j of jobs) if (!byId.has(j.ig_media_id)) byId.set(j.ig_media_id, { id: j.ig_media_id });
  return [...byId.values()];
}

// Pure: the comments and replies on one Reel that the account has not answered yet.
export function unansweredInstagram(mediaId: string, permalink: string, data: any[], own: string | undefined): ViewerComment[] {
  const out: ViewerComment[] = [];
  const isOwn = (x: any) => !!own && x.username === own;
  for (const c of data ?? []) {
    const replies: any[] = c.replies?.data ?? [];
    const answered = (x: any) => replies.some((r) => isOwn(r) && +new Date(r.timestamp) > +new Date(x.timestamp) && (x === c || String(r.text ?? '').includes(`@${x.username}`)));
    for (const x of [c, ...replies]) {
      if (isOwn(x) || answered(x)) continue;
      const ours = x === c ? undefined : replies.filter((r) => isOwn(r) && +new Date(r.timestamp) < +new Date(x.timestamp))
        .sort((a, b) => +new Date(b.timestamp) - +new Date(a.timestamp))[0];
      const thread = ours ? { ours: String(ours.text ?? ''), theirs: isOwn(c) ? undefined : String(c.text ?? '') } : undefined;
      out.push({ platform: 'instagram', id: x.id, video_id: mediaId, author: x.username ?? 'someone', text: x.text ?? '', published_at: x.timestamp, link: permalink, ...(thread ? { thread } : {}) });
    }
  }
  return out;
}

async function instagramComments(): Promise<ViewerComment[]> {
  igSeen = { reels: 0, read: 0, errors: 0, hidden: 0 };
  if (!config.instagramToken || !config.instagramUserId) return [];
  const token = await igToken();
  const out: ViewerComment[] = [];
  const errors: string[] = [];
  const hidden: { link: string; n: number; count: number; id: string }[] = [];
  let read = 0;
  try {
    igUsername ??= (await ig('me', { fields: 'username', access_token: token }, 'GET')).username as string;
  } catch (e: any) {
    errors.push(String(e.message ?? e));
  }
  const media = errors.length ? [] : await recentMedia(token);
  for (const m of media) {
    // Every Reel is read, also one whose comments_count says 0: the count can lag behind a new
    // comment, and a skipped Reel was a silent gap.
    try {
      const permalink = m.permalink ?? (await ig(m.id, { fields: 'permalink', access_token: token }, 'GET')).permalink ?? '';
      const data = await igPages(`${m.id}/comments`, { fields: 'id,text,username,timestamp,replies{id,text,username,timestamp}', limit: '50', access_token: token });
      out.push(...unansweredInstagram(m.id, permalink, data, igUsername));
      const n = igHiddenCount(m.count, data);
      if (n > 0) hidden.push({ link: permalink, n, count: m.count!, id: m.id });
      read++;
    } catch (e: any) {
      // One deleted or broken Reel must not hide the comments on all the others.
      errors.push(String(e.message ?? e));
      console.warn(`[comments] Instagram media ${m.id}:`, e.message);
    }
  }
  igSeen = { reels: media.length, read, errors: errors.length, hidden: hidden.reduce((a, h) => a + h.n, 0) };
  console.log(`[comments] Instagram: ${media.length} Reels, ${read} read, ${out.length} unanswered, ${errors.length} errors, ${igSeen.hidden} held back`);
  await warnHidden(hidden).catch((e) => console.error('[comments] hidden-comments notice failed', e.message));
  if (!errors.length) {
    await setSetting('ig_comments_error', null);
    return out;
  }
  const msg = errors[0];
  // A dead token is already reported (once a day) by the Instagram posting run.
  if (igTokenDead(msg)) return out;
  // Say why with the exact fix, again once a day while it stays broken. Before 20 Dec 2026 this
  // only happened when NO Reel could be read, so a few broken Reels lost their comments silently.
  const prev = await getSetting<{ msg: string; at: string } | string | null>('ig_comments_error');
  const last = prev && typeof prev === 'object' ? prev : undefined;
  if (!last || last.msg !== msg || Date.now() - +new Date(last.at) > 86_400_000) {
    await setSetting('ig_comments_error', { msg, at: new Date().toISOString() });
    const head = read > 0
      ? `⚠️ <b>Comments on ${errors.length} of ${media.length} Instagram Reels could not be read.</b> The other Reels and YouTube still come through.`
      : '⚠️ <b>Instagram comments are not coming through.</b> YouTube comments still do.';
    await say(`${head}\n${igFixText(esc(msg))}`);
  }
  return out;
}

// Instagram counts comments the app is not given (age-restricted Reel, a commenter you restricted,
// Meta's own filters). Those can't get a draft, so say so instead of staying quiet: once per Reel
// and count, so the same held-back comment is reported once.
async function warnHidden(hidden: { link: string; n: number; count: number; id: string }[]): Promise<void> {
  const told = (await getSetting<Record<string, number>>('ig_hidden_told')) ?? {};
  const fresh = hidden.filter((h) => told[h.id] !== h.count);
  if (!fresh.length) return;
  const total = fresh.reduce((a, h) => a + h.n, 0);
  const lines = fresh.slice(0, 5).map((h) => `• ${h.n} of ${h.count} on <a href="${esc(h.link)}">this Reel</a>`);
  await say([
    `⚠️ <b>Instagram shows ${total} comment${total === 1 ? '' : 's'} it does not give the bot</b>, so ${total === 1 ? 'it gets' : 'they get'} no draft:`,
    ...lines,
    'Your move: send Claude a screenshot of them for the reply text.',
  ].join('\n'));
  const keep: Record<string, number> = {};
  for (const h of hidden) keep[h.id] = h.count;
  await setSetting('ig_hidden_told', keep);
}

// ---------- shared ----------

async function jobFor(c: ViewerComment): Promise<JobLite | undefined> {
  const col = c.platform === 'youtube' ? 'youtube_video_id' : 'ig_media_id';
  return one<JobLite>(`SELECT id, facts, packaging, format, script FROM jobs WHERE ${col} = $1`, [c.video_id]);
}

// What the video showed: its rank strip opening and its on-screen lines, so a reply can explain them.
function videoText(job: JobLite | undefined): VideoText | undefined {
  const s = job?.script;
  if (!s) return undefined;
  return { opening: s.opening, lines: (s.beats ?? []).map((b) => (b.on_screen || b.vo || '').trim()).filter(Boolean) };
}

async function askModel(c: ViewerComment, title: string, facts: Facts | undefined, u: any, hide: boolean, video?: VideoText): Promise<ModelView | undefined> {
  try {
    const thread = c.thread ? { ours: maskForModel(c.thread.ours), theirs: c.thread.theirs ? maskForModel(c.thread.theirs) : undefined } : undefined;
    return await chatCommentJson<ModelView>({ temperature: 0.2, ...modelPrompt(maskForModel(c.text), title, facts, u, hide, video, thread) });
  } catch (e: any) {
    console.warn('[comments] Gemini and Groq unavailable, sorting by rules:', e.message);
    return undefined;
  }
}

export function telegramText(c: ViewerComment, job: JobLite | undefined, d: Draft): string {
  const where = c.platform === 'instagram' ? 'Instagram' : 'YouTube';
  const video = job ? `#${job.id} ${esc(job.packaging?.title ?? '')}` : 'a video that is not linked to a job';
  const lines = [
    `💬 <b>${where} ${c.thread ? 'reply to our reply' : 'comment'}</b> on ${video}`,
    `<i>${esc(c.author)}:</i> ${esc(c.text.slice(0, 700))}`,
    '',
  ];
  if (d.reply) lines.push(`<b>${esc(d.action)}</b> (tap to copy):`, `<code>${esc(d.reply)}</code>`);
  else lines.push(`<b>${esc(d.action)}</b>`);
  if (c.link) lines.push('', `<a href="${esc(c.link)}">Open the comment</a>`);
  return lines.join('\n');
}

// Keep the stored comments within the privacy policy's 30 days.
async function purge(): Promise<void> {
  await q(`DELETE FROM comments WHERE published_at < now() - interval '${MAX_AGE_DAYS + 1} days'`);
}

async function handle(list: ViewerComment[]): Promise<{ sent: number; waiting: number }> {
  const cutoff = Date.now() - MAX_AGE_DAYS * 86_400_000;
  const fresh: ViewerComment[] = [];
  for (const c of list) {
    if (!c.text.trim() || +new Date(c.published_at) < cutoff) continue;
    if (await one('SELECT 1 FROM comments WHERE platform = $1 AND id = $2', [c.platform, c.id])) continue;
    fresh.push(c);
  }
  // Newest first: early replies help a Short most. The rest wait for the next hourly run.
  fresh.sort((a, b) => +new Date(b.published_at) - +new Date(a.published_at));
  const now = fresh.slice(0, MAX_PER_RUN);
  for (const c of now) {
    const job = await jobFor(c);
    const facts = job?.facts ?? undefined;
    const u = facts ? CATALOG.find((d) => d.id === facts.dataset_id) : undefined;
    const hide = job?.format !== 'SCALE'; // every quiz format: the top of the ranking is the answer
    const video = videoText(job);
    const model = await askModel(c, job?.packaging?.title ?? '', u ? facts : undefined, u, hide, video);
    const d = draftFor(c.text, u ? facts : undefined, u, model, hide, video, c.thread);
    await say(telegramText(c, job, d));
    await q(
      `INSERT INTO comments (platform, id, video_id, job_id, author, text, published_at, kind, action, reply)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
      [c.platform, c.id, c.video_id, job?.id ?? null, c.author, c.text, c.published_at, d.kind, d.action, d.reply ?? null],
    );
  }
  return { sent: now.length, waiting: fresh.length - now.length };
}

export async function checkComments(p: YtPayload): Promise<{ sent: number; waiting: number }> {
  await purge();
  const youtube = Array.isArray(p.threads);
  const list = [...unansweredYoutube(p), ...(await instagramComments())];
  const r = await handle(list);
  const run: CommentsRun = { at: new Date().toISOString(), youtube, ig_reels: igSeen.reels, ig_read: igSeen.read, ig_errors: igSeen.errors, ig_hidden: igSeen.hidden, unanswered: list.length, sent: r.sent };
  await setSetting('comments_last_run', run);
  if (youtube) await setSetting('comments_last_wf6', run.at);
  if (r.sent) office.finished('analyst', `Drafted replies to ${r.sent} comment${r.sent === 1 ? '' : 's'}`);
  console.log(`[comments] ${list.length} unanswered, ${r.sent} sent to Telegram, ${r.waiting} waiting for the next run`);
  return r;
}

// One check at a time, outside the render lane: since 8 Dec (PR #58) comments use Gemini/Groq, not
// the VPS model, so they no longer have to wait behind a render. A call during a check runs once
// right after it, with the newest payload.
let checking = false;
let next: YtPayload | undefined;
export function runCommentsCheck(p: YtPayload): 'started' | 'queued' {
  if (checking) {
    // A later WF6 payload replaces a waiting watchdog one, never the other way round.
    if (!next || Array.isArray(p.threads)) next = p;
    return 'queued';
  }
  checking = true;
  void (async () => {
    let payload: YtPayload | undefined = p;
    while (payload) {
      try {
        await checkComments(payload);
      } catch (e: any) {
        console.error('[comments] failed:', e);
        await alert(`Comment check failed: ${e.message}`);
      }
      payload = next;
      next = undefined;
    }
    checking = false;
  })();
  return 'started';
}

// Instagram comments were read only when WF6 (n8n, YouTube) called in, so a stopped or failing WF6
// silently stopped the Instagram drafts too (11 Dec 2026: two birth-rate Reel comments got none).
// Now the worker reads Instagram itself when no check ran for 75 minutes, and says once a day when
// WF6 has not called for 3 hours, so missing drafts are never silent again.
export async function commentsWatchdog(): Promise<void> {
  const last = await getSetting<CommentsRun | null>('comments_last_run');
  const age = last ? Date.now() - +new Date(last.at) : Infinity;
  if (age > 75 * 60_000 && !checking) runCommentsCheck({});
  const wf6 = await getSetting<string | null>('comments_last_wf6');
  if (!wf6 || Date.now() - +new Date(wf6) < 3 * 3_600_000) return;
  const warned = await getSetting<string | null>('comments_wf6_warned');
  if (warned && Date.now() - +new Date(warned) < 86_400_000) return;
  await setSetting('comments_wf6_warned', new Date().toISOString());
  await say([
    '⚠️ <b>YouTube comment drafts stopped.</b> n8n has not sent comments since ' + esc(new Date(wf6).toISOString().slice(0, 16).replace('T', ' ')) + ' UTC. Instagram drafts still come (the worker reads those itself now).',
    'Fix: open n8n → <b>WF6 Comments</b> → Executions, open the last red run. If a YouTube node says the credential expired, open that credential, tap <b>Reconnect</b>, sign in with the channel account, then set WF6 Active.',
  ].join('\n'));
}

export async function commentsStatus(tz: string, fmt: (d: Date, tz: string) => string): Promise<string> {
  const r = await getSetting<CommentsRun | null>('comments_last_run');
  if (!r) return 'Comment drafts: no check yet';
  const ig = r.ig_reels ? `Instagram ${r.ig_read}/${r.ig_reels} Reels read${r.ig_errors ? `, ${r.ig_errors} errors` : ''}${r.ig_hidden ? `, ${r.ig_hidden} comments held back by Instagram` : ''}` : 'Instagram not read';
  return `Comment drafts: last check ${fmt(new Date(r.at), tz)} (${r.youtube ? 'YouTube + ' : 'no YouTube, '}${ig}; ${r.sent} drafted)`;
}
