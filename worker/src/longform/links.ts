// Points the weekly long-form's Shorts at it, with no hand step.
//
// YouTube Studio's "Related video" (the clickable link under a Short) is not in the YouTube Data API
// (checked 13 Dec 2026: no field on the videos resource, nothing in the revision history), and
// automating Studio itself breaks YouTube's Terms ("access the Service using any automated means").
// URLs in Shorts descriptions are not clickable, but @mentions are. So once a long-form is public,
// each Short made from the same datasets gets one line in its description naming the long video and
// a clickable @handle that opens the channel, where the newest long video is first on the Videos tab.
//
// n8n's WF9 (n8n/workflows/auto/wf9.json) asks for the list every 10 minutes, checks each video is
// a public video on our channel, puts the line in (replacing an older one, so a Short always points
// at the newest long video) and reports back. One Telegram message only if something failed.
import { config } from '../config.js';
import { getSetting, setSetting, q } from '../db.js';
import { alert, esc } from '../telegram.js';

export const LINKER = 'WF9 Link Shorts to long-form';
// Every line this writes starts with this, so a later long-form replaces it instead of adding one.
export const MARK = '▶ Longer video:';

interface Link { job: number; video_id: string; longform: number; line: string; state: 'pending' | 'done' | 'failed'; detail?: string; updated_at: string }
type Book = Record<string, Link>;

async function book(): Promise<Book> {
  return (await getSetting<Book>('short_links')) ?? {};
}
async function save(l: Link): Promise<void> {
  const b = await book();
  b[l.job] = { ...l, updated_at: new Date().toISOString() };
  await setSetting('short_links', b);
}

export async function linkerReady(): Promise<boolean> {
  return ((await getSetting<{ workflows: string[] }>('n8n_auto'))?.workflows ?? []).includes(LINKER);
}

export function linkLine(title: string, handle = config.channelHandle): string {
  const h = handle.startsWith('@') ? handle : `@${handle}`;
  // YouTube refuses < and > in descriptions.
  return `${MARK} "${title.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim()}" on ${h} (Videos tab)`;
}

// Called when a long-form goes public: one entry per related Short that is on YouTube.
export async function queueShortLinks(n: number, title: string, jobIds: number[]): Promise<number> {
  if (!jobIds.length) return 0;
  const jobs = await q<{ id: number; youtube_video_id: string | null }>(
    `SELECT id, youtube_video_id FROM jobs WHERE id = ANY($1) AND youtube_video_id IS NOT NULL`, [jobIds]);
  const line = linkLine(title);
  for (const j of jobs) await save({ job: j.id, video_id: j.youtube_video_id!, longform: n, line, state: 'pending', updated_at: '' });
  return jobs.length;
}

// WF9's list.
export async function pendingShortLinks() {
  return Object.values(await book()).filter((l) => l.state === 'pending').map((l) => ({ job: l.job, video_id: l.video_id, line: l.line, mark: MARK }));
}

export async function shortLinkResult(jobId: number, body: { ok: boolean; detail?: string }): Promise<void> {
  const l = (await book())[jobId];
  if (!l || l.state !== 'pending') return;
  await save({ ...l, state: body.ok ? 'done' : 'failed', detail: body.detail });
  await reportIfFinished(l.longform);
}

// Every 10 minutes: a link WF9 hasn't answered in 6 hours counts as failed.
export async function shortLinkWatch(): Promise<void> {
  const stale = Date.now() - 6 * 3600_000;
  for (const l of Object.values(await book())) {
    if (l.state !== 'pending' || +new Date(l.updated_at) > stale) continue;
    await save({ ...l, state: 'failed', detail: 'WF9 never answered' });
    await reportIfFinished(l.longform);
  }
}

// Silent when every Short got its line. Otherwise one message once the long-form's batch is done.
async function reportIfFinished(n: number): Promise<void> {
  const all = Object.values(await book()).filter((l) => l.longform === n);
  if (all.some((l) => l.state === 'pending')) return;
  const failed = all.filter((l) => l.state === 'failed');
  if (!failed.length) return;
  const reasons = [...new Set(failed.map((l) => l.detail ?? 'no reason given'))].slice(0, 3);
  await alert(`🔗 ${failed.length} of ${all.length} Shorts didn't get the link to long-form #${n} in their description (${esc(reasons.join('; '))}). Nothing breaks: those Shorts just don't point at it. Claude can look at it next time you're in.`);
}
