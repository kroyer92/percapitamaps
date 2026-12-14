// The writing half of production: script, hooks, packaging and the critic, with code checks
// between every step. No database access here, so test-render can use it directly.
import { config, FORMAT_NAMES, type Format } from './config.js';
import { chatJson } from './llm.js';
import { factsForLlm, type Facts } from './facts.js';
import * as P from './prompts.js';
import { HIGH_END } from './data/catalog.js';
import { asksWhich, fitLength, guessLine, hookFallbacks, planFor, writePlanned, type Slot } from './plan.js';
import { speakable } from './voice.js';
import { spokenName, type Opening } from './opening.js';
import { findCountries } from './comment-draft.js';
import { allowedNumbers, checkScript, isMinor, type Filler, checkText, isBanned, numbersIn, spoils, wordCount, type Script, type Spoiler } from './validate.js';

export interface Hook { type: string; text: string }
export interface Packaging {
  title: string;
  summary: string;
  hashtags: string[];
  pinned_comment: string;
  ig_caption: string;
  ig_hashtags: string[];
  search_tags: string[];
  description?: string;
}
export interface Critic { verdict: string; issues: { type: string; beat?: number; detail: string }[]; fix_hint?: string }

export interface Content {
  script: Script;
  originalHook: string;
  hooks: Hook[];
  chosenHook: number; // index into hooks; -1 means the script's own first line
  hookType: string;
  packaging: Packaging;
  critic: Critic;
}

export class NeedsHuman extends Error {
  constructor(message: string, public detail?: unknown) { super(message); }
}

export function wordsFor(band?: string): [number, number] {
  const m = band?.match(/^(\d+)-(\d+)$/);
  const [lo, hi] = m ? [Number(m[1]), Number(m[2])] : [28, 40];
  return [Math.round(lo * 3), Math.round(hi * 3)]; // the voice speaks about 3 words a second
}

async function writeScript(question: string, format: Format, system: string, allowed: Set<string>, words: [number, number], spoiler: Spoiler | undefined, fillers: Filler[], twist?: string, fixHint?: string, onStep: (s: string) => void = () => {}, tiedNames: string[] = []): Promise<Script> {
  let hint = fixHint;
  let last: string[] = [];
  let best: { script: Script; minor: number } | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    onStep(`Writing the script, try ${attempt + 1} of 3`);
    const script = await chatJson<Script>({ temperature: 0.6, system, user: P.scriptUser(question, format, words, twist, hint), numPredict: 2000 });
    const errors = checkScript(script, allowed, [Math.round(words[0] * 0.9), Math.round(words[1] * 1.1)], spoiler, fillers, tiedNames);
    if (!errors.length) return script;
    onStep(`Try ${attempt + 1} had problems: ${errors.map((e) => e.replace('(minor) ', '')).join(' | ')}`);
    if (errors.every(isMinor) && (!best || errors.length < best.minor)) best = { script, minor: errors.length };
    last = errors;
    hint = [fixHint, ...errors.map((e) => e.replace('(minor) ', ''))].filter(Boolean).join(' ');
  }
  // Only minor problems left (a bit short, a repeat): use the best attempt rather than fail.
  if (best) return best.script;
  throw new NeedsHuman('The script failed the code checks three times.', last);
}

// The code already checked every number against FACTS, and the code is right about numbers more
// often than a small model reading a long JSON. So a number_not_in_facts complaint only stands when
// the code agrees; when it was the only complaint, the script passes.
function trustCodeOnNumbers(critic: Critic, script: Script, pk: Packaging, allowed: Set<string>): void {
  critic.issues = Array.isArray(critic.issues) ? critic.issues : [];
  const texts = [...script.beats.flatMap((b) => [b.vo, b.on_screen]), pk.title, pk.summary, pk.pinned_comment, pk.ig_caption];
  const numbersOk = texts.every((t) => checkText('', String(t ?? ''), allowed).length === 0);
  if (!numbersOk) return;
  const before = critic.issues.length;
  critic.issues = critic.issues.filter((i) => i.type !== 'number_not_in_facts');
  if (before && !critic.issues.length && critic.verdict !== 'pass') {
    critic.verdict = 'pass';
    critic.fix_hint = 'Overruled: every number was checked against FACTS in code.';
  }
}

function usePlainLines(critic: Critic, script: Script, slots: Slot[], pk: Packaging, question: string): void {
  const beats = critic.issues.map((i) => Number(i.beat)).filter((b) => b >= 1 && b <= slots.length);
  // No beat named (or a packaging issue): every line goes plain, and the title falls back too.
  const all = beats.length < critic.issues.length;
  slots.forEach((s, i) => { if (all || beats.includes(i + 1)) script.beats[i].vo = s.fallback; });
  if (all) { pk.title = question.slice(0, 70); pk.summary = question; }
  critic.verdict = 'pass';
  critic.fix_hint = `Plain lines used for ${all ? 'every beat' : `beat ${beats.join(', ')}`} after the critic failed twice.`;
}

// The #1 country is the payoff of every format except SCALE, so it (or its number) must never be in
// the title, description, tags or pinned comment: job #35's description opened "Romania ranks first".
export function spoilerFor(facts: Facts, format: Format): Spoiler | undefined {
  const top = facts.ranking[0];
  return format !== 'SCALE' && top ? { name: top.name, value: top.display, iso3: top.iso3, unit: facts.unit } : undefined;
}

// Swaps any packaging field that gives the answer away for a safe line built in code. Returns the
// fields it changed, so the caller can log them.
export function hideAnswer(pk: Packaging, facts: Facts, format: Format, question: string): string[] {
  const sp = spoilerFor(facts, format);
  if (!sp) return [];
  const fixed: string[] = [];
  const swap = <K extends 'title' | 'summary' | 'pinned_comment' | 'ig_caption'>(k: K, safe: string) => {
    if (spoils(String(pk[k] ?? ''), sp)) { pk[k] = safe; fixed.push(k); }
  };
  swap('title', question.slice(0, 70));
  swap('summary', `Make your guess before the reveal: ${facts.countries_count} countries ranked, and #1 comes last.`);
  swap('pinned_comment', 'What was your guess before the reveal, and where does your country rank?');
  swap('ig_caption', `${question}\nGuess before the reveal.`);
  for (const k of ['search_tags', 'hashtags', 'ig_hashtags'] as const) {
    const kept = (pk[k] ?? []).filter((t) => !spoils(t.replace(/^#/, ''), sp) && !t.toLowerCase().includes(sp.name.toLowerCase().replace(/\s+/g, '')));
    if (kept.length !== (pk[k] ?? []).length) { pk[k] = kept; fixed.push(k); }
  }
  return fixed;
}

// A Guess video shows three options and the viewer picks one. A hook that names any of them gives
// the game away: job #61 opened "The top workforce is 4.4 times America's total" with the US as
// option C, and its other hooks said "does not belong to India" and "Is the US the largest?". So no
// hook may name an option, not even as a comparison ("America's", "Americans", "the US" all count).
// Returns the options the text names; empty means the hook is safe.
export function namedOptions(text: string, facts: Pick<Facts, 'guess'>, format: Format): string[] {
  const opts = format === 'GUESS' ? facts.guess?.options ?? [] : [];
  if (!opts.length || !text) return [];
  const found = findCountries(text);
  return opts.filter((o) => found.includes(o.iso3)).map((o) => o.name);
}

export function buildDescription(p: Packaging, facts: Facts, musicCredit?: string): string {
  return [
    p.summary,
    '',
    `Source: ${facts.source_line.replace(/^Data: /, '')} ${facts.source_url}`,
    `Method: latest year with data for ${facts.countries_count} countries; regional aggregates and territories under 300,000 people removed.`,
    facts.note ?? '',
    musicCredit ? `Music: ${musicCredit}` : '',
    '',
    'Spotted a mistake? Say so in the comments. Corrections get pinned.',
    '',
    p.hashtags.join(' '),
  ].filter((l, i, arr) => l !== '' || arr[i - 1] !== '').join('\n').trim();
}

// The final YouTube title. The model often copies a search phrase in lower case
// ("where can $100 buy the most?"), so the first letter is always made a capital.
export function seriesTitle(raw: string, format: Format, n?: number): string {
  const title = raw.replace(/^\s*(\p{Ll})/u, (_m, c: string) => c.toUpperCase());
  if (!config.seriesNaming || !n) return title;
  return `${title} | ${FORMAT_NAMES[format].replace('If the World Were 100 People', '100 People')} #${n}`;
}

// The last spoken line of a hot video: an open question the viewer answers with their own country.
export function hotCloser(facts: Pick<Facts, 'threshold'>): { vo: string; on_screen: string } {
  return facts.threshold && Number(facts.threshold.count) > 0
    ? { vo: 'Is your country on the list? Tell me below.', on_screen: 'Is YOUR country on it?' }
    : { vo: 'So where does your country land? Tell me below.', on_screen: 'Where does YOUR country land?' };
}

// A hot video ends by asking the viewer where their own country lands, so the comments have
// something to answer. The line is built in code (no number, no answer), after the critic.
export function endOnQuestion(script: Script, facts: Facts): void {
  const last = script.beats[script.beats.length - 1];
  if (!last) return;
  const c = hotCloser(facts);
  last.vo = `${last.vo.trim().replace(/([^.!?])$/, '$1.')} ${c.vo}`;
  last.on_screen = c.on_screen;
}

export async function generateContent(opts: {
  question: string;
  format: Format;
  facts: Facts;
  twist?: string;
  lengthBand?: string;
  hookType?: string;
  opening?: Opening; // Map Reveal only: the rank strip opening (opening.ts)
  onStep?: (s: string) => void;
  recentLines?: string[][]; // spoken lines of the last few videos, so wording doesn't repeat
  hot?: boolean; // the argue-about slot (hot.ts): twist title, open-question ending
}): Promise<Content> {
  const { question, format, facts } = opts;
  const opening = format === 'MAP_REVEAL' ? opts.opening : undefined;
  const onStep = opts.onStep ?? (() => {});
  // The plan only depends on the facts, so it is made first: every country it names (the guess
  // may be Russia at #14) then goes into FACTS, where the writer and the critic can see its number.
  const slots = planFor(format, question, facts, opening);
  const named = new Set((slots ?? []).map((sl) => sl.country).filter(Boolean));
  const mentioned = facts.ranking.filter((r) => named.has(r.name) || r.iso3 === opening?.iso).map((r) => r.iso3);
  const llmFacts = factsForLlm(facts, format, mentioned);
  const system = P.contentSystem(JSON.stringify(llmFacts));
  const allowed = allowedNumbers(llmFacts, question);
  const tiedNames = facts.bottom_tie ? facts.ranking.filter((r) => r.display === facts.bottom_tie!.display).map((r) => r.name) : [];
  const words = wordsFor(opts.lengthBand);
  // SCALE has no single winner to hide.
  // Ranks 2-6 first, then the anchor countries (e.g. USA, UK), all straight from FACTS.
  const anchors = new Set(Object.keys(facts.anchors));
  const fillers: Filler[] = format === 'SCALE' ? [] : [
    ...facts.ranking.slice(1, 6),
    ...facts.ranking.filter((r) => anchors.has(r.iso3) && r.rank > 6),
  ].map((r) => ({ name: r.name, iso3: r.iso3, display: r.display, rank: r.rank }));
  const spoiler = spoilerFor(facts, format);

  let fixHint: string | undefined;
  for (let round = 0; round < 2; round++) {
    // The planned writer: the code fixes the story, the model writes the lines. A format the
    // code can't plan (missing facts) falls back to asking the model for the whole script.
    let script: Script;
    let roundSlots = slots; // the plan minus any spare beat left out for length
    if (slots) {
      // Slot numbers are computed from the facts (e.g. two groups added up), so they are allowed too.
      for (const sl of slots) for (const n of sl.numbers) for (const x of numbersIn(n)) allowed.add(x);
      const names = [...facts.ranking.map((r) => r.name), ...(opening ? [spokenName(opening.iso)] : [])];
      script = await writePlanned(system, slots, spoiler?.name ?? '', fixHint, onStep, opts.recentLines, names, facts.unit);
      // A spare beat (Map Reveal #6) stays only when the video would be too short without it.
      const fit = fitLength(slots, script.beats, speakable);
      script.beats = fit.beats;
      roundSlots = fit.slots;
      if (fit.dropped) onStep(`Left out ${fit.dropped} spare beat: the video is long enough without it`);
      // The plan sets the length, so only real problems (numbers, codes) stop a planned script.
      // No fillers: padding a planned script added 3 extra rank lines and pushed job #16 to 63 s.
      const check = () => checkScript(script, allowed, [Math.round(words[0] * 0.9), Math.round(words[1] * 1.1)], spoiler, [], tiedNames)
        .filter((e) => !isMinor(e) && !e.startsWith('Total spoken words'));
      let left = check();
      // A hook over the limit is swapped for a short plain one instead of stopping the video (job #87).
      if (left.some((e) => e.startsWith('The hook (beat 1)'))) {
        onStep(`Hook too long ("${script.beats[0].vo}"); using a short plain hook`);
        script.beats[0].vo = hookFallbacks(question)[0];
        left = check();
      }
      if (left.length) throw new NeedsHuman('The planned script failed the code checks.', left);
    } else {
      script = await writeScript(question, format, system, allowed, words, spoiler, fillers, opts.twist, fixHint, onStep, tiedNames);
    }
    let originalHook = script.beats[0].vo;

    onStep('Writing alternative hooks');
    // Hooks: keep only the ones that pass the same number and length checks.
    // Guess: the script's own hook may not name an option either; the question is the safe line.
    // A question over 9 words is too long for a hook, so a short plain hook is used instead.
    if (namedOptions(originalHook, facts, format).length) originalHook = script.beats[0].vo = hookFallbacks(question)[0];
    const optionNames = format === 'GUESS' ? facts.guess?.options.map((o) => o.name) : undefined;
    const h = await chatJson<{ hooks: Hook[]; test_first: number }>({ temperature: 0.6, system, user: P.hooksUser(question, script.beats[0].vo, optionNames) });
    // Guess: only lines that ask which of the three countries wins (asksWhich in plan.ts).
    const hooks = (h.hooks ?? []).filter((x) => x?.text && wordCount(x.text) <= 10 && !isBanned(x.text) && !spoils(x.text, spoiler) && !namedOptions(x.text, facts, format).length && numbersIn(x.text).every((n) => allowed.has(n)) && (format !== 'GUESS' || asksWhich(x.text))).slice(0, 5);
    const dropped = (h.hooks ?? []).filter((x) => x?.text && namedOptions(x.text, facts, format).length);
    if (dropped.length) onStep(`Dropped ${dropped.length} hook(s) that named an answer option`);
    let chosen = -1;
    // The rank strip keeps its own line (the alternatives stay as buttons on the preview), and
    // shows the words the voice says instead of the question: one text on screen, not two.
    const oneText = () => { if (opening) script.beats[0].on_screen = script.beats[0].vo; };
    if (opening) oneText();
    else {
      if (opts.hookType) chosen = hooks.findIndex((x) => x.type === opts.hookType);
      if (chosen < 0 && hooks.length) chosen = Math.max(0, Math.min(hooks.length - 1, (h.test_first ?? 1) - 1));
      if (chosen >= 0) script.beats[0].vo = hooks[chosen].text;
      if (wordCount(question) <= 9) script.beats[0].on_screen = question;
    }

    onStep('Writing the title and description');
    const pk = await chatJson<Packaging>({ temperature: 0.6, system, user: P.packagingUser(question, script.beats[0].vo, facts.source_line, spoiler, opts.hot ? 'hot' : 'search') });
    pk.title = (pk.title ?? question).replace(/#\S+/g, '').trim().slice(0, 70);
    pk.title = pk.title.replace(/^(\p{Ll})/u, (c) => c.toUpperCase());
    pk.hashtags = (pk.hashtags ?? ['#shorts', '#maps', '#geography']).slice(0, 3);
    pk.search_tags = (pk.search_tags ?? []).slice(0, 10);
    pk.ig_hashtags = (pk.ig_hashtags ?? []).slice(0, 5);
    // A title or summary with a number that isn't in the facts falls back to the question.
    if (checkText('title', pk.title, allowed).length) pk.title = question.slice(0, 70);
    if (!pk.summary || checkText('summary', pk.summary, allowed).length) pk.summary = question;
    // A title or summary that reads the ranking backwards (Gini: "most equal") falls back to the question,
    // which already passed the same check when it was queued.
    const wrongWay = HIGH_END[facts.dataset_id]?.wrongWay;
    if (wrongWay?.test(pk.title)) pk.title = question.slice(0, 70);
    if (wrongWay?.test(pk.summary)) pk.summary = question;
    const hidden = hideAnswer(pk, facts, format, question);
    if (hidden.length) onStep(`Packaging named the answer; replaced: ${hidden.join(', ')}`);

    onStep('Fact-checking');
    const critic = await chatJson<Critic>({ temperature: 0.1, system, user: P.criticUser(JSON.stringify(script.beats), JSON.stringify(pk)) });
    trustCodeOnNumbers(critic, script, pk, allowed);
    if (critic.verdict !== 'pass' && round === 1 && roundSlots) {
      // Second fail on a planned script: swap the flagged lines for the plan's plain lines, which
      // are built from the facts in code, instead of sending the topic to dead letter.
      onStep(`Critic failed again; using plain lines for: ${critic.issues.map((i) => i.beat ?? 'packaging').join(', ')}`);
      usePlainLines(critic, script, roundSlots, pk, question);
      oneText();
    }
    if (critic.verdict === 'pass') {
      if (opening) script.opening = opening;
      // Last guard: whatever path wrote it, a Guess opens with a "which country" question.
      if (format === 'GUESS' && !asksWhich(script.beats[0].vo)) {
        onStep(`Guess opening "${script.beats[0].vo}" doesn't ask which country; using "${guessLine(question, facts)}"`);
        script.beats[0].vo = guessLine(question, facts);
        chosen = -1;
      }
      if (opts.hot) endOnQuestion(script, facts);
      return { script, originalHook, hooks, chosenHook: chosen, hookType: opening ? 'RANK_STRIP' : chosen >= 0 ? hooks[chosen].type : 'SCRIPT', packaging: pk, critic };
    }
    fixHint = critic.fix_hint || critic.issues?.map((i) => i.detail).join(' ');
    if (round === 1) throw new NeedsHuman('The fact-check critic failed the script twice.', critic);
  }
  throw new NeedsHuman('unreachable');
}
