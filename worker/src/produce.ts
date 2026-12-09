// WF2's work: claim the best topic, build facts, write, render, check, and send the preview.
import fs from 'node:fs/promises';
import path from 'node:path';
import { config, FORMAT_NAMES, type Format } from './config.js';
import { one, q } from './db.js';
import { getDataset } from './datasets.js';
import { bottomTieOf, loadFacts, MIN_ABOVE_FLOOR, type Facts } from './facts.js';
import { generateContent, NeedsHuman, type Content, type Hook } from './content.js';
import { openingFor, spokenName, type Opening } from './opening.js';
import { cutOnScreen, wordCount } from './validate.js';
import { takeModelsUsed, unloadModels } from './llm.js';
import { lowEndProblem } from './discover.js';
import { MAP_VERSION, renderShort } from './render.js';
import { runQa, qaSummary, type QaReport } from './qa.js';
import { esc, sendVideo, say, alert, type Keyboard } from './telegram.js';
import { fitFormat, pickFormat, blockedFormat } from './formats.js';
import { hotTurn } from './hot.js';
import { pickVariant } from './tune.js';
import { chosenOpening } from './analytics.js';
import { localDate } from './lib/time.js';
import type { VoiceClip } from './voice.js';
import type { MusicPick } from './audio.js';
import * as office from './activity.js';
import { queue } from './lib/queue.js';

// A data source or model that is down or too slow is a passing problem, not a bad topic. Such a
// job is tried again by itself (twice, 20 and 40 minutes later) and the topic keeps its place.
export const AUTO_RETRIES = 2;
const RETRY_MINUTES = [20, 40];

export function isTemporary(e: any): boolean {
  if (e?.temporary || e?.name === 'TimeoutError' || e?.name === 'AbortError') return true;
  const msg = String(e?.message ?? e);
  return /timeout|timed out|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|did not answer|\b(429|50[0-4])\b/i.test(msg);
}

function retryLater(retry: number): string {
  const minutes = RETRY_MINUTES[retry] ?? RETRY_MINUTES[RETRY_MINUTES.length - 1];
  setTimeout(() => queue.add('produce', async () => { await produceOne(0, retry + 1); }), minutes * 60_000).unref?.();
  return `I'll try again by myself in ${minutes} minutes`;
}

function retryPreviewLater(id: number, tries: number) {
  setTimeout(() => queue.add('preview', async () => {
    try {
      await sendPreview(id);
    } catch (e: any) {
      if (tries < 3) return retryPreviewLater(id, tries + 1);
      await alert(`Job #${id}'s preview still could not be sent (${e.message}). The video is saved; send /produce or wait for the next run.`);
    }
  }), 5 * 60_000).unref?.();
}

export interface JobRow {
  id: number;
  topic_id: number;
  status: string;
  format: Format;
  voice: string;
  length_band: string | null;
  hook_type: string | null;
  opening: 'rank_strip' | 'classic' | null; // Map Reveal opening test; null outside it
  facts: Facts;
  script: Content['script'];
  hooks: { list: Hook[]; original: string };
  packaging: Content['packaging'];
  critic: Content['critic'];
  chosen_hook: number;
  video_path: string | null;
  render: { clips: VoiceClip[]; seconds: number; music?: MusicPick; map?: number } | null;
  qa: QaReport | null;
  slot_at: Date | null;
  series_no: number | null;
  youtube_video_id: string | null;
  youtube_url: string | null;
  published_at: Date | null;
  created_at: Date;
}

export function pickVoice(): string {
  if (config.voice) return config.voice;
  if (config.voiceRotation === 'alternate_days') {
    const d = localDate(new Date(), config.slotTz);
    const dayNumber = Math.floor(Date.UTC(d.y, d.m - 1, d.d) / 86_400_000);
    return dayNumber % 2 === 0 ? config.voiceA : config.voiceB;
  }
  return config.voiceA;
}

async function nthJob(): Promise<number> {
  const r = await one<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE status NOT IN ('needs_human','dead_letter')");
  return r?.n ?? 0;
}

export function jobDir(id: number) {
  return path.join(config.rendersDir, 'jobs', String(id));
}

export function jobVideo(id: number) {
  return path.join(config.rendersDir, `job-${id}.mp4`);
}

// The Map Reveal opening test: the opening with fewer live videos goes next (the rank strip on a
// tie after a classic, and to start), so both get the same mix of topics and days. Failed and
// rejected jobs don't count, which keeps the published videos even. Once the test is decided (the
// Telegram Apply button, or MR_OPENING in .env) every video gets that opening.
async function pickOpening(strip: Opening): Promise<Opening | undefined> {
  const chosen = await chosenOpening(); // the test's verdict, applied from Telegram (or MR_OPENING)
  if (chosen) return chosen === 'rank_strip' ? strip : undefined;
  const c = await one<{ strip: number; classic: number; last: string | null }>(
    `SELECT count(*) FILTER (WHERE opening = 'rank_strip')::int AS strip, count(*) FILTER (WHERE opening = 'classic')::int AS classic,
       (SELECT opening FROM jobs WHERE opening IS NOT NULL ORDER BY id DESC LIMIT 1) AS last
     FROM jobs WHERE opening IS NOT NULL AND status NOT IN ('needs_human','dead_letter','skipped','render_failed','rejected')`);
  const s = c?.strip ?? 0, k = c?.classic ?? 0;
  return s < k || (s === k && c?.last !== 'rank_strip') ? strip : undefined;
}

export async function claimTopic(preferred: Format, onlyTopic?: number, exclude: number[] = []) {
  // A topic sent back by the code (redoTopic) is claimed by id, so that exact video is made next.
  if (onlyTopic) return one<any>(`UPDATE topics SET status = 'producing' WHERE id = $1 AND status = 'idea' RETURNING *`, [onlyTopic]);
  const blocked = (await blockedFormat()) ?? '';
  // Every other video is an argue-about topic (hot.ts); the rest are the control. When one side has
  // nothing waiting, the other side's topic is made rather than no video.
  const hot = await hotTurn();
  return one<any>(
    `UPDATE topics SET status = 'producing'
     WHERE id = (
       SELECT t.id FROM topics t JOIN datasets d ON d.id = t.dataset_id
       WHERE t.status = 'idea' AND d.enabled AND NOT (t.id = ANY($3::bigint[]))
         AND (t.source IN ('pinned','launch','followup') OR (t.source = 'hot' AND d.spec->>'pinned' = 'true') OR d.last_used_at IS NULL OR d.last_used_at < now() - interval '21 days')
       ORDER BY (t.source = 'pinned') DESC, ((t.source = 'hot') = $4) DESC, (t.source = 'launch') DESC,
         CASE WHEN t.source IN ('pinned','launch','hot') THEN t.priority END DESC NULLS LAST,
         (t.format = $1) DESC, (t.format = $2) ASC, t.priority DESC, t.id
       LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING *`,
    [preferred, blocked, exclude, hot],
  );
}

// Videos rejected because the old wording called one of many tied countries "last" ("Last:
// Zimbabwe 0%" in the nuclear Short) or showed a median that was just that shared value. The data
// was fine, so the topic goes back in the queue once, to be made again with the new wording. A topic
// that already has a newer job is left alone, so this never loops.
export async function requeueTiedRejects(): Promise<string[]> {
  const rows = await q<{ id: number; topic_id: number; facts: Facts; script: Content['script']; question: string }>(
    `SELECT j.id, j.topic_id, j.facts, j.script, t.question FROM jobs j JOIN topics t ON t.id = j.topic_id
     WHERE j.status = 'rejected' AND j.updated_at > now() - interval '7 days' AND t.status = 'skipped'
       AND j.facts IS NOT NULL AND j.script IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM jobs j2 WHERE j2.topic_id = j.topic_id AND j2.id > j.id)`);
  const back: string[] = [];
  for (const r of rows) {
    const tie = bottomTieOf(r.facts.ranking ?? []);
    if (!tie || tie.above < MIN_ABOVE_FLOOR) continue;
    const tied = new Set(r.facts.ranking.filter((x) => x.display === tie.display).map((x) => x.name));
    const screens = (r.script?.beats ?? []).map((b) => b.on_screen ?? '');
    const badLast = screens.some((t) => t.startsWith('Last: ') && [...tied].some((n) => t.includes(n)));
    const badMedian = tie.median_at_floor && screens.some((t) => t === `World median: ${tie.display}`);
    if (!badLast && !badMedian) continue;
    await q(`UPDATE topics SET status = 'idea' WHERE id = $1 AND status = 'skipped'`, [r.topic_id]);
    back.push(r.question);
  }
  if (back.length) await say(`↩️ Back in the queue with the fixed wording (no more "last" for a tied country): ${back.map((x) => `"${esc(x)}"`).join(', ')}`);
  return back;
}

// exclude: topics that already failed in this run, so the next try picks a different one.
export async function produceOne(skips = 0, retry = 0, onlyTopic?: number, exclude: number[] = []): Promise<number | undefined> {
  const preferred = await pickFormat();
  const topic = await claimTopic(preferred, onlyTopic, exclude);
  if (!topic && onlyTopic) return undefined; // already made or picked up by a run in the meantime
  if (!topic) {
    await alert('WF2 found no topics to produce. Run WF1 (Discover) or queue the launch concepts.');
    return undefined;
  }
  const ds = await getDataset(topic.dataset_id);
  const blocked = await blockedFormat();
  // A pinned topic (data/pinned.ts) was planned for its format, so it keeps it.
  const pinned = topic.source === 'pinned';
  let format: Format = config.formats.includes(topic.format) && (pinned || topic.format !== blocked) ? topic.format : preferred;
  format = fitFormat(format, ds);

  const n = await nthJob();
  const lengthBand = await pickVariant('length', n);
  const hookType = await pickVariant('hook', n);
  const voice = pickVoice();
  const job = await one<{ id: number }>(
    `INSERT INTO jobs (topic_id, status, format, voice, length_band, hook_type) VALUES ($1, 'producing', $2, $3, $4, $5) RETURNING id`,
    [topic.id, format, voice, lengthBand, hookType],
  );
  const id = job!.id;
  office.working('writer', `Picked "${topic.question}" and is loading the data`, id);
  const stage = { now: `loading the data (${ds.sourceName ?? ds.id})` };
  try {
    const facts = await loadFacts(ds, format);
    stage.now = 'writing the script';
    if (format === 'THEN_NOW' && (!facts.series || facts.series.years.length < 10)) {
      format = 'MAP_REVEAL';
      await q('UPDATE jobs SET format = $2 WHERE id = $1', [id, format]);
    }
    await q('UPDATE jobs SET facts = $2 WHERE id = $1', [id, facts]);
    // A ranking needs a clear #1. When the top countries share the same value (internet use: many
    // countries at 100%), there is no story, so the topic is dropped and the next one is tried.
    const tied = facts.ranking.filter((r) => r.display === facts.ranking[0]?.display).length;
    if (format !== 'SCALE' && tied >= 2) {
      await q(`UPDATE jobs SET status = 'skipped', error = $2, updated_at = now() WHERE id = $1`, [id, `top ${tied} tied at ${facts.ranking[0].display}`]);
      await q(`UPDATE topics SET status = 'skipped' WHERE id = $1`, [topic.id]);
      office.finished('writer', `Skipped "${topic.question}": top ${tied} tied, no clear #1`, id);
      await alert(`Skipped "${topic.question}": the top ${tied} countries are all at ${facts.ranking[0].display}, so there is no #1.${skips < 2 ? ' Trying the next topic.' : ''}`);
      return skips < 2 ? produceOne(skips + 1, retry) : undefined;
    }
    // Most countries at the same lowest value is fine (the script counts them instead of naming one
    // as last), but with only a handful above it there is no top 5 to count down.
    const bt = facts.bottom_tie;
    if (format !== 'SCALE' && bt && bt.above < MIN_ABOVE_FLOOR) {
      const why = `only ${bt.above} of ${bt.of} countries are above ${bt.display}`;
      await q(`UPDATE jobs SET status = 'skipped', error = $2, updated_at = now() WHERE id = $1`, [id, why]);
      await q(`UPDATE topics SET status = 'skipped' WHERE id = $1`, [topic.id]);
      office.finished('writer', `Skipped "${topic.question}": ${why}`, id);
      await alert(`Skipped "${topic.question}": ${why}, so there is no top 5.${skips < 2 ? ' Trying the next topic.' : ''}`);
      return skips < 2 ? produceOne(skips + 1, retry) : undefined;
    }
    // Ideas queued before the low-end check existed can still ask about the cheapest or poorest.
    const low = lowEndProblem(topic.question, topic.dataset_id);
    if (low) {
      await q(`UPDATE jobs SET status = 'skipped', error = $2, updated_at = now() WHERE id = $1`, [id, low]);
      await q(`UPDATE topics SET status = 'skipped' WHERE id = $1`, [topic.id]);
      office.finished('writer', `Skipped "${topic.question}": ${low}`, id);
      await alert(`Skipped "${topic.question}": it ${low}.${skips < 2 ? ' Trying the next topic.' : ''}`);
      return skips < 2 ? produceOne(skips + 1, retry) : undefined;
    }
    // The last 10 scripts, so the writer can steer clear of wording they already used.
    const recent = await q<{ script: Content['script'] }>(`SELECT script FROM jobs WHERE script IS NOT NULL AND id <> $1 ORDER BY id DESC LIMIT 10`, [id]);
    const recentLines = recent.map((r) => (r.script?.beats ?? []).map((b) => b.vo ?? ''));
    // Only Map Reveals that could take either opening are in the test, so both get the same kind of
    // topic. One without a famous country ranked 2nd to 15th keeps the classic and sits the test out.
    // A pinned news topic sits the test out too: its views say more about the news than the opening.
    const strip = format === 'MAP_REVEAL' && !pinned ? openingFor(facts) : undefined;
    const opening = strip && (await pickOpening(strip));
    if (strip) await q('UPDATE jobs SET opening = $2 WHERE id = $1', [id, opening ? 'rank_strip' : 'classic']);
    takeModelsUsed(); // forget the topic checks; record only the models that write this video
    const content = await generateContent({ question: topic.question, format, facts, twist: topic.expected_twist, lengthBand: lengthBand ?? undefined, hookType: hookType ?? undefined, opening, recentLines, hot: topic.source === 'hot', onStep: (step) => { console.log(`[job ${id}] ${step}`); office.working('writer', step, id); } });
    await q(
      `UPDATE jobs SET script = $2, hooks = $3, packaging = $4, critic = $5, chosen_hook = $6, hook_type = $7, status = 'rendering', updated_at = now() WHERE id = $1`,
      [id, { ...content.script, models: takeModelsUsed() }, { list: content.hooks, original: content.originalHook }, content.packaging, content.critic, content.chosenHook, content.hookType],
    );
    office.finished('writer', `Script ready: "${content.packaging.title}"`, id);
    await unloadModels();
    await renderAndPreview(id, false, stage);
    return id;
  } catch (e: any) {
    const human = e instanceof NeedsHuman;
    // Rendered and checked fine, only the Telegram preview failed: keep the video, send it again.
    // Any error counts here, not just network ones: the video passed QA, so the topic is not the problem.
    if (stage.now === 'sending the preview') {
      await alert(`Job #${id} (${topic.question}) is made, but sending the preview failed: ${e.message}\nNothing to do: I'll send it again in 5 minutes.`);
      retryPreviewLater(id, 1);
      return id;
    }
    if (!human && isTemporary(e)) {
      office.failJob(id, `Failed while ${stage.now}: ${e.message}`);
      await q(`UPDATE jobs SET status = 'render_failed', error = $2, attempts = attempts + 1, updated_at = now() WHERE id = $1`, [id, `${stage.now}: ${String(e.message ?? e)}`]);
      await q(`UPDATE topics SET status = 'idea' WHERE id = $1`, [topic.id]); // no strike: the topic was not the problem
      const next = retry < AUTO_RETRIES ? `Nothing to do: ${retryLater(retry)}.` : 'Nothing to do: it failed 3 times in a row, so the next scheduled run (07:00 or 15:00 UTC) tries again.';
      await alert(`Job #${id} (${topic.question}) failed while ${stage.now}: ${e.message}\nThis is a temporary problem with an outside service, not the topic. ${next}`);
      return id;
    }
    office.failJob(id, `${human ? 'Needs a human look' : 'Failed'}: ${e.message}`);
    await q(`UPDATE jobs SET status = $2, error = $3, attempts = attempts + 1, updated_at = now() WHERE id = $1`, [id, human ? 'needs_human' : 'render_failed', String(e.message ?? e)]);
    const t = await one<{ fail_count: number }>(
      `UPDATE topics SET fail_count = fail_count + 1, status = CASE WHEN fail_count + 1 >= 3 THEN 'failed' ELSE 'idea' END, priority = priority - 1 WHERE id = $1 RETURNING fail_count`,
      [topic.id],
    );
    // The run still makes a video: the next topic is tried at once (twice at most), so one bad topic
    // never costs the day's slot. Job #87 stopped the 07:00 run on a hook that was too long.
    const nextTopic = skips < 2;
    await alert(`Job #${id} (${topic.question}) ${human ? 'could not be written' : `failed while ${stage.now}`}: ${e.message}${e.detail ? `\n${JSON.stringify(e.detail).slice(0, 600)}` : ''}${t && t.fail_count >= 3 ? '\nThe topic failed 3 times and was moved to dead letter.' : '\nThe topic stays in the queue for a later run.'}${nextTopic ? '\nNothing to do: I am making the next topic now.' : ''}`);
    return nextTopic ? produceOne(skips + 1, retry, undefined, [...exclude, topic.id]) : id;
  }
}

export async function renderAndPreview(id: number, reuseClips = false, stage = { now: '' }): Promise<void> {
  stage.now = 'rendering the video';
  const job = (await one<JobRow>('SELECT * FROM jobs WHERE id = $1', [id]))!;
  const ds = await getDataset((await one<{ dataset_id: string }>('SELECT dataset_id FROM topics WHERE id = $1', [job.topic_id]))!.dataset_id);
  const dir = jobDir(id);
  const res = await renderShort({
    workDir: dir,
    outFile: jobVideo(id),
    format: job.format,
    facts: job.facts,
    ds,
    beats: job.script.beats,
    opening: job.script.opening,
    voice: job.voice,
    seed: id,
    reuseClips: reuseClips && job.render ? job.render.clips : undefined,
    onStep: (step) => {
      console.log(`[job ${id}] ${step}`);
      if (step.startsWith('Recording')) office.working('narrator', `Recording the voice (${job.voice})`, id);
      else if (step.startsWith('Voice recorded')) { office.finished('narrator', step, id); office.working('editor', 'Laying the voice on the timeline', id); }
      else office.working('editor', step.replace(/ \(the first run.*\)$/, ''), id);
    },
    onProgress: (p) => office.progress('editor', p),
  }).catch((e) => { office.failJob(id, `Render failed: ${e.message}`); throw e; });
  office.finished('editor', `Rendered ${res.seconds.toFixed(1)} s of video`, id);
  office.working('checker', 'Checking format, loudness, dead air, numbers and speech', id);
  stage.now = 'checking the video';
  const qa = await runQa({
    video: res.video,
    voiceTrack: path.join(dir, 'voice.wav'),
    beats: res.props.beats,
    fps: 30,
    sourceLine: job.facts.source_line,
    license: job.facts.license,
    numbersOk: true,
    criticVerdict: job.critic?.verdict,
    heard: res.heard,
    guessOptions: job.format === 'GUESS' ? job.facts.guess?.options : undefined,
  }).catch((e) => { office.failJob(id, `QA crashed: ${e.message}`); throw e; });
  await q(`UPDATE jobs SET video_path = $2, render = $3, qa = $4, status = $5, updated_at = now() WHERE id = $1`, [
    id, res.video, { clips: res.clips, seconds: res.seconds, music: res.music, map: MAP_VERSION }, qa, qa.passed ? 'awaiting_approval' : 'render_failed',
  ]);
  const bad = qa.checks.filter((c) => c.status === 'fail').map((c) => c.name);
  if (qa.passed) office.finished('checker', `All checks passed${qa.checks.some((c) => c.status === 'warn') ? ' (with warnings)' : ''}`, id);
  else office.failed('checker', `Failed: ${bad.join(', ')}`, id);
  if (!qa.passed) {
    await alert(`Job #${id} failed QA:\n${qaSummary(qa)}`);
    return;
  }
  stage.now = 'sending the preview';
  await sendPreview(id);
}

export function previewKeyboard(job: Pick<JobRow, 'id' | 'hooks' | 'chosen_hook'>): Keyboard {
  const hookButtons = (job.hooks?.list ?? []).map((h, i) => ({ text: `Hook ${i + 1}`, callback_data: `hk:${job.id}:${i}` })).filter((_, i) => i !== job.chosen_hook);
  return [
    [{ text: '✅ Approve', callback_data: `ap:${job.id}` }, { text: '❌ Reject', callback_data: `rj:${job.id}` }],
    ...(hookButtons.length ? [hookButtons] : []),
  ];
}

export async function sendPreview(id: number): Promise<void> {
  const job = (await one<JobRow>('SELECT * FROM jobs WHERE id = $1', [id]))!;
  const topic = await one<any>('SELECT * FROM topics WHERE id = $1', [job.topic_id]);
  const hooks = job.hooks?.list ?? [];
  const lines = [
    `<b>#${id}</b> · ${FORMAT_NAMES[job.format]} · ${job.voice} · ${job.render?.seconds.toFixed(1)} s${job.script.models?.length ? ` · written by ${esc(job.script.models.join(', '))}` : ''}`,
    `<b>Q:</b> ${esc(topic.question)}`,
    `<b>Hook now:</b> ${esc(job.script.beats[0].vo)}`,
    ...(job.format === 'MAP_REVEAL' ? [`<b>Opening test:</b> ${openingText(job)}`] : []),
    ...hooks.map((h, i) => `${i === job.chosen_hook ? '▶' : `${i + 1}.`} ${esc(h.type)}: ${esc(h.text)}`),
    `<b>Title:</b> ${esc(job.packaging.title)}`,
    `<b>Why this video:</b> ${esc(topic.trend_link ? `rides "${topic.trend_link}"` : topic.source === 'pinned' ? 'pinned to the front of the queue' : topic.source === 'hot' ? 'argue-about slot (every other video; the rest are the control)' : topic.source === 'launch' ? 'launch concept' : topic.source === 'followup' ? 'follow-up to a winner' : 'evergreen angle')}${topic.expected_twist ? ` · ${esc(topic.expected_twist)}` : ''}`,
    `<b>Source:</b> ${esc(job.facts.source_line)}`,
    esc(qaSummary(job.qa!)),
  ];
  const messageId = await sendVideo(job.video_path!, lines.join('\n'), previewKeyboard(job));
  if (messageId) await q('UPDATE jobs SET telegram_message_id = $2 WHERE id = $1', [id, messageId]);
  office.waiting('publisher', `#${id} is waiting for your OK in Telegram`, id);
}

function openingText(job: Pick<JobRow, 'opening' | 'script' | 'facts'>): string {
  const o = job.script.opening;
  if (job.opening === 'rank_strip' && o) return `rank strip (${esc(spokenName(o.iso))} #${o.rank}). A Hook button switches it to the classic opening and out of the test.`;
  if (job.opening === 'classic') return 'classic (the question over the whole map).';
  return openingFor(job.facts) ? 'classic, not counted.' : 'classic, not counted: no famous country is ranked 2nd to 15th.';
}

export async function swapHook(id: number, index: number): Promise<void> {
  const job = (await one<JobRow>('SELECT * FROM jobs WHERE id = $1', [id]))!;
  const hook = job.hooks?.list?.[index];
  if (!hook) return;
  // Another hook doesn't fit the rank strip, so the video goes back to the classic opening, with
  // the question on screen as before the test. The test then leaves it out: counting it as classic
  // would give that side the topics the rank strip didn't suit.
  const toClassic = job.opening === 'rank_strip';
  const question = toClassic ? (await one<{ question: string }>('SELECT question FROM topics WHERE id = $1', [job.topic_id]))!.question : '';
  const beats = job.script.beats.map((b, i) => (i !== 0 ? b : toClassic
    ? { ...b, vo: hook.text, on_screen: wordCount(question) <= 9 ? question : cutOnScreen(question) }
    : { ...b, vo: hook.text }));
  const script = { ...job.script, beats, opening: toClassic ? undefined : job.script.opening };
  await q(`UPDATE jobs SET script = $2, chosen_hook = $3, hook_type = $4, opening = $5, status = 'rendering', updated_at = now() WHERE id = $1`,
    [id, script, index, hook.type, toClassic ? null : job.opening]);
  await say(`🎬 Re-rendering #${id} with hook ${index + 1} (${esc(hook.type)})${toClassic ? ' and the classic opening, outside the opening test' : ''}. About 5 minutes.`);
  await renderAndPreview(id, true);
}

// Previews lost to Telegram refusing the caption's HTML ("can't parse entities", job #84 on
// 17 Nov 2026) before the caption was made safe. The video passed QA and is still on disk, so it
// goes back to waiting for approval, the topic gets its strike back, and the preview is sent again.
// Runs at start-up; a topic that already has a newer job is left alone, so nothing is made twice.
export async function resendLostPreviews(): Promise<number[]> {
  const rows = await q<{ id: number; topic_id: number; video_path: string }>(
    `SELECT j.id, j.topic_id, j.video_path FROM jobs j JOIN topics t ON t.id = j.topic_id
     WHERE j.status = 'render_failed' AND j.error ILIKE '%can''t parse entities%'
       AND j.video_path IS NOT NULL AND (j.qa->>'passed')::boolean IS TRUE
       AND j.updated_at > now() - interval '14 days' AND t.status IN ('idea','failed')
       AND NOT EXISTS (SELECT 1 FROM jobs j2 WHERE j2.topic_id = j.topic_id AND j2.id > j.id)
     ORDER BY j.id`);
  const sent: number[] = [];
  for (const r of rows) {
    if (!(await fs.stat(r.video_path).then(() => true, () => false))) continue;
    await q(`UPDATE topics SET status = 'producing', fail_count = GREATEST(fail_count - 1, 0), priority = priority + 1 WHERE id = $1`, [r.topic_id]);
    await q(`UPDATE jobs SET status = 'awaiting_approval', error = NULL, attempts = GREATEST(attempts - 1, 0), updated_at = now() WHERE id = $1`, [r.id]);
    try {
      await say(`📨 The preview of #${r.id} failed earlier on a formatting error in the caption. That is fixed, so here it is again. Nothing else to do.`);
      await sendPreview(r.id);
      sent.push(r.id);
    } catch (e: any) {
      console.error(`[resend ${r.id}]`, e.message);
      retryPreviewLater(r.id, 1);
    }
  }
  return sent;
}

// Topics whose planned script failed only because the hook fell back to a question over 10 words
// (job #87 on 19 Nov 2026: "Which country generates the highest share of its electricity from
// wind?"). That is fixed, so each one gets its strike and place back and is made again now. Runs at
// start-up; a topic that already has a newer job is left alone, so this never loops.
export async function redoLongHookFails(): Promise<number[]> {
  const rows = await q<{ id: number; topic_id: number; question: string }>(
    `SELECT j.id, j.topic_id, t.question FROM jobs j JOIN topics t ON t.id = j.topic_id
     WHERE j.status = 'needs_human' AND j.error = 'The planned script failed the code checks.'
       AND j.updated_at > now() - interval '3 days' AND t.status = 'idea'
       AND array_length(regexp_split_to_array(trim(t.question), '\\s+'), 1) > 10
       AND NOT EXISTS (SELECT 1 FROM jobs j2 WHERE j2.topic_id = j.topic_id AND j2.id > j.id)
     ORDER BY j.id`);
  for (const r of rows) {
    await q(`UPDATE topics SET fail_count = GREATEST(fail_count - 1, 0), priority = priority + 1 WHERE id = $1`, [r.topic_id]);
    await say(`🔁 Job #${r.id} (${esc(r.question)}) stopped on a hook that was too long. That is fixed, so I am making it again now. Nothing to do.`);
    queue.add('produce', async () => { await produceOne(2, 0, r.topic_id); });
  }
  return rows.map((r) => r.id);
}

// Videos the QA gate stopped only for a true peak over -1 dBTP (job #88 on 19 Nov 2026), before the
// final mix limited true peak itself. The script and voice were fine, so each one is mixed and checked
// again with the same script and voice. Runs at start-up; one that already has a newer job for its
// topic, or that is no longer in render_failed, is left alone, so this never loops.
export async function redoTruePeakFails(): Promise<number[]> {
  const rows = await q<{ id: number; question: string }>(
    `SELECT j.id, t.question FROM jobs j JOIN topics t ON t.id = j.topic_id
     WHERE j.status = 'render_failed' AND j.render IS NOT NULL
       AND (j.qa->>'passed')::boolean IS FALSE
       AND j.updated_at > now() - interval '3 days' AND t.status IN ('producing','idea')
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(j.qa->'checks') c WHERE c->>'status' = 'fail' AND c->>'name' = 'True peak')
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j.qa->'checks') c WHERE c->>'status' = 'fail' AND c->>'name' <> 'True peak')
       AND NOT EXISTS (SELECT 1 FROM jobs j2 WHERE j2.topic_id = j.topic_id AND j2.id > j.id)
     ORDER BY j.id`);
  for (const r of rows) {
    await q(`UPDATE jobs SET status = 'rendering', updated_at = now() WHERE id = $1`, [r.id]);
    await q(`UPDATE topics SET status = 'producing' WHERE id = (SELECT topic_id FROM jobs WHERE id = $1)`, [r.id]);
    await say(`🔁 Job #${r.id} (${esc(r.question)}) was stopped because the sound peaked too high. The final mix now limits that itself, so I am making it again now. Nothing to do.`);
    queue.add(`re-mix #${r.id} (true peak)`, async () => { await renderAndPreview(r.id, true); });
  }
  return rows.map((r) => r.id);
}

// Videos the QA gate stopped only because Whisper spells a word another way than the script: "tons"
// for "tonnes", "C02" for "CO₂" (job #136 on 8 Dec 2026, word error rate 17% with a fine voice).
// The comparison now treats those as the same word, so each one is rendered and checked again with
// the same script and voice. Runs at start-up; the new check no longer lists those words, and one
// with a newer job for its topic is left alone, so this never loops.
export async function redoSpellingFails(): Promise<number[]> {
  const rows = await q<{ id: number; question: string }>(
    `SELECT j.id, t.question FROM jobs j JOIN topics t ON t.id = j.topic_id
     WHERE j.status = 'render_failed' AND j.render IS NOT NULL
       AND (j.qa->>'passed')::boolean IS FALSE
       AND j.updated_at > now() - interval '5 days' AND t.status IN ('producing','idea')
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(j.qa->'checks') c WHERE c->>'status' = 'fail' AND c->>'name' = 'Voice says the script'
                   AND c->>'detail' ~ 'said "[^"]*(tonne|metre|litre|c o)')
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j.qa->'checks') c WHERE c->>'status' = 'fail' AND c->>'name' <> 'Voice says the script')
       AND NOT EXISTS (SELECT 1 FROM jobs j2 WHERE j2.topic_id = j.topic_id AND j2.id > j.id)
     ORDER BY j.id`);
  for (const r of rows) {
    await q(`UPDATE jobs SET status = 'rendering', updated_at = now() WHERE id = $1`, [r.id]);
    await q(`UPDATE topics SET status = 'producing' WHERE id = (SELECT topic_id FROM jobs WHERE id = $1)`, [r.id]);
    await say(`🔁 Job #${r.id} (${esc(r.question)}) was stopped because the speech check read "tons" and "CO2" as wrong words. That is fixed, so I am checking it again now. Nothing to do.`);
    queue.add(`re-check #${r.id} (speech spelling)`, async () => { await renderAndPreview(r.id, true); });
  }
  return rows.map((r) => r.id);
}

export async function cleanupOldRenders(): Promise<void> {
  const old = await q<{ id: number }>(
    `SELECT id FROM jobs WHERE status IN ('published','rejected','render_failed','needs_human','dead_letter','test') AND updated_at < now() - interval '14 days' AND video_path IS NOT NULL`);
  for (const { id } of old) {
    await fs.rm(jobDir(id), { recursive: true, force: true });
    await fs.rm(jobVideo(id), { force: true });
    await q('UPDATE jobs SET video_path = NULL WHERE id = $1', [id]);
  }
}
