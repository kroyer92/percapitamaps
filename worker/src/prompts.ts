// The five language-model prompts from the plan (section B3). Temperatures: angle 0.7,
// script/hooks/packaging 0.6, critic 0.1.
import { config, type Format } from './config.js';

export const ANGLE_SYSTEM = `You choose stories for "${config.channelName}", a YouTube Shorts channel. Each Short reveals one surprising fact about the world, proven by a single public dataset and shown as a map or chart. You never invent numbers. You only propose angles that the listed dataset can prove or disprove. You avoid health advice, financial advice, elections, named private individuals, and tragedies. Questions are about which countries rank highest, how countries compare, or how many countries cross a line; never about the lowest-ranked countries in a way that mocks them.`;

export function angleUser(signals: string, datasets: string, recent: string, count = 8): string {
  return `Trend signals from the last 24 hours:
${signals}
Datasets you may use (id | title | unit | latest_year | countries):
${datasets}
Already published or queued (do not repeat these angles or close variants):
${recent}
Propose ${count} angles. Every video ranks countries from the highest value of its dataset down, so each question must be answered by the country with the HIGHEST value, in the dataset's own terms (its title and unit). Never turn a measure into something it doesn't measure: GDP per person shows where people earn the most, not where money goes furthest or where life is cheapest. No questions about the lowest, cheapest, least or fewest.
Prefer angles where a viewer in the US or UK would confidently guess wrong. Use a trend signal when one genuinely fits; otherwise pick evergreen angles. About half should be about money, work, prices or technology.
Formats: MAP_REVEAL (world map fills in, twist revealed), COUNTDOWN (top 10 ranking), THEN_NOW (race over decades; only for datasets with a long history), SCALE (only for totals that can be split as "if the world were 100 ..."), GUESS (three options, then the answer; its question must ask WHICH country wins, starting with "Which" or "Where", never "how much" or "how many").
Return JSON only:
{"angles":[{
 "dataset_id": "...",
 "question": "the viewer-facing question, max 12 words",
 "expected_twist": "the result you expect and why it surprises, max 25 words",
 "format": "MAP_REVEAL|COUNTDOWN|THEN_NOW|SCALE|GUESS",
 "trend_link": "the signal text it rides, or null",
 "scores": {"curiosity":1,"shareability":1,"comment_bait":1,"evergreen":1}
}]}`;
}

// Second look at the proposed angles: does the dataset's #1 (its highest value) answer each question?
export function fitUser(rows: { question: string; title: string; unit: string; highMeans?: string }[]): string {
  return `Each video below ranks countries by one dataset, highest value first, and reveals the #1 as the answer to its question.
For each, say whether "the country with the highest value of the dataset" honestly answers the question, using only what that dataset measures. Answer no when the question asks about the low end, or about something the dataset doesn't measure (prices, what money buys, causes, opinions).
${rows.map((r, i) => `${i + 1}. Question: "${r.question}" | dataset: ${r.title} (${r.unit})${r.highMeans ? `; its #1 is ${r.highMeans}` : ''}`).join('\n')}
Return JSON only: {"fits":[true,false,...]} with exactly ${rows.length} values, in order.`;
}

// Script, hooks, packaging and the critic all share this system prompt, so it starts with the
// same text every time. Ollama then reuses the already-read FACTS instead of reading them again
// for each call, which is most of the time on a CPU-only server.
export function contentSystem(facts: string): string {
  return `You write and check YouTube Shorts for "${config.channelName}". Each Short reveals one surprising fact, proven by the FACTS below. Style: plain spoken English, short sentences, present tense, no filler words, no "did you know", no "let's dive in", no emojis. The narrator is calm and confident, never hyped. Every number must be copied exactly from FACTS; a number that is not in FACTS may not be stated. Never claim causes the data doesn't show. Countries in visuals use the 3-letter "code" given in FACTS.
FACTS:
${facts}`;
}

const FORMAT_GUIDE: Record<Format, string> = {
  MAP_REVEAL: 'The world map is on screen the whole time. Story in this order: (1) hook question; (2) what most people would guess, with zoom_to on that country; (3) two or three surprising contenders from FACTS, each with its own zoom_to or highlight and its value; (4) the reveal: one beat with reveal_answer that names the #1 and its value; (5) one last surprising contrast that leads back to the question. Use map_fill on beat 1 or 2.',
  COUNTDOWN: 'Count down from #10 to #1 using bar_add visuals; you may group the lower ranks in one beat. The #1 lands in the final third with reveal_answer.',
  THEN_NOW: 'A bar race runs from then_vs_now.start_year to the latest year. Use race_year:{YYYY} visuals in order. Compare where countries started with where they are now.',
  SCALE: 'A grid of 100 people (or 100 units) is on screen. Use scale_grid visuals; each beat lights up one group from if_the_world_were_100.',
  GUESS: 'Beat 2 shows the three options with visual flag_row and asks the viewer to guess. The next beat is only "Think about it." with visual pause. Then reveal_answer, then context.',
};

export function scriptUser(question: string, format: Format, words: [number, number], twist?: string, fixHint?: string): string {
  return `TASK: write the voiceover script.
QUESTION: ${question}
FORMAT: ${format}. ${FORMAT_GUIDE[format]}
${twist ? `EXPECTED TWIST (from the planner; if FACTS don't support it, build the story around what FACTS actually show): ${twist}\n` : ''}Write exactly 10 beats.
Rules:
- Total spoken words between ${words[0]} and ${words[1]}.
- Beat 1 is the hook: max 9 words, starts mid-thought, and creates a gap only the ending closes. It must NOT name the #1 country or its value.
- Do not name, zoom to or highlight the #1 country, or say its value, before the final third. Build up to it, then name it clearly with its value near the end.
- After the hook, every beat has 7 to 9 spoken words: a full sentence with a country and a fact, not a fragment. Every beat names a visual change.
- By beat 3, state what most people would guess, so the twist has something to break.
- Every beat adds a new fact or contrast. Never repeat or rephrase an earlier beat.
- The last beat is a sharp final fact or contrast, not a summary. Never "that's the list", "now you know" or similar. It must lead naturally back into beat 1 when the video loops, and must not say "subscribe" or "follow".
- On-screen text is max 6 words per beat and never repeats the voiceover word for word.
- Write numbers as digits exactly as they appear in FACTS (for example "2,389 hours", "$64,000", "71.2%").
- A country visual takes exactly one code from FACTS, for example zoom_to:NZL. Never a list.
${fixHint ? `- FIX THESE PROBLEMS FROM THE LAST ATTEMPT: ${fixHint}\n` : ''}Return JSON only:
{"beats":[{"vo":"...","on_screen":"...","visual":"one of: map_fill, zoom_to:{code}, highlight:{code}, bar_add:{code}, race_year:{YYYY}, counter:{rank}, scale_grid, flag_row, pause, reveal_answer","emphasis_words":["..."]}],
 "loop_check":"one sentence on how the last beat flows into the first"}`;
}

export function hooksUser(question: string, hook: string, options?: string[]): string {
  const opts = options?.length
    ? `\nThe viewer picks from these options: ${options.join(', ')}. EVERY line is a question that one of the options answers: it starts with "Which" or "Where" and ends with "?" (for example "Which country gives each person the most land?"). Never ask "how much" or "how many", and never write a statement. NEVER name any of the options, not as a comparison ("4 times America's"), not to rule one out ("not India"), not as a question ("Is it the US?"), and no nicknames or demonyms (America, Americans, Chinese, Indian). Any line that names an option is thrown away.`
    : '';
  return `TASK: write the first line. The first 1.5 seconds decide whether a viewer swipes. Never name the #1 country or its value; the ending reveals it.${opts}
QUESTION: ${question}
CURRENT HOOK: ${hook}
Write 5 alternative opening lines, max 9 words each, one per type:
1 CONTRADICTION: breaks a belief most viewers hold.
2 DIRECT_QUESTION: a question the viewer instantly answers in their head, wrongly.
3 RANK_TEASE: points at the #1 without naming it.
4 YOU: puts the viewer's own country or life in the frame.
5 STAKES: a number or contrast that sounds wrong but is in FACTS.
Then pick the one to test first and say why in max 15 words.
Return JSON only:
{"hooks":[{"type":"CONTRADICTION","text":"..."},{"type":"DIRECT_QUESTION","text":"..."},{"type":"RANK_TEASE","text":"..."},{"type":"YOU","text":"..."},{"type":"STAKES","text":"..."}],"test_first":1,"reason":"..."}`;
}

// Title rules. "search": the default, a phrase people type. "hot" (the argue-about topics, hot.ts):
// a statement with a twist, the way the map Shorts that break out are titled ("Every Country Where
// Roblox Is Banned", "McDonald's Has NEVER Opened in These Countries").
const TITLE_RULE = {
  search: `"max 60 characters; contains a search phrase people type (for example 'countries ranked by', 'which country has the most'); no ALL CAPS words; no hashtags"`,
  hot: `"max 60 characters; a statement with a twist that people want to argue with or check for their own country (for example 'The ONLY Countries Richer Than America Per Person', 'Every Country Where Tourists Outnumber Locals'); exactly one word in capitals is allowed (ONLY, EVERY, NEVER, MORE, BEATS); you may name a famous country that is NOT the answer; no question mark; no hashtags"`,
};
const PINNED_RULE = {
  search: `"one question that invites a specific answer (their country, their guess), max 20 words"`,
  hot: `"one open question people will answer with their own country or opinion (for example 'Where does your country land, and does it surprise you?'), max 20 words, no single right answer"`,
};

export function packagingUser(question: string, hook: string, sourceLine: string, answer?: { name: string; value: string }, style: 'search' | 'hot' = 'search'): string {
  const hide = answer
    ? `\nThe answer is the payoff of the video. NEVER write "${answer.name}" or its value (${answer.value}) in any field below, not even in tags. The viewer must watch to find out.`
    : '';
  return `TASK: write the metadata. ${style === 'hot' ? 'Titles make a claim people want to check against their own country, not a dry search phrase, and never clickbait the video does not deliver.' : 'Titles are searchable phrases people actually type, not clickbait.'}${hide}
QUESTION: ${question}
HOOK: ${hook}
SOURCE LINE: ${sourceLine}
Return JSON only:
{
 "title": ${TITLE_RULE[style]},
 "summary": "one sentence that makes people want the answer without giving it (a curiosity gap)",
 "hashtags": ["#shorts", "two more lowercase topic hashtags like #maps #geography"],
 "pinned_comment": ${PINNED_RULE[style]},
 "ig_caption": "2 short lines, no hashtags",
 "ig_hashtags": ["5 lowercase hashtags"],
 "search_tags": ["8 tags, phrases people search"]
}`;
}

export function criticUser(beats: string, packaging: string): string {
  return `TASK: you are now a strict fact-checking editor. Approve nothing that could mislead a viewer.
SCRIPT: ${beats}
PACKAGING: ${packaging}
Check and return JSON only:
{
 "verdict": "pass" | "fail",
 "issues": [
  {"type":"number_not_in_facts|causal_claim|misleading_framing|advice|sensitive|hook_too_long|dead_beat|repetition|loop_broken","beat":1,"detail":"..."}
 ],
 "fix_hint": "one sentence for the writer if verdict is fail"
}
Fail if: any number is not in FACTS; any sentence implies a cause the data doesn't show; the title or hook promises something the video doesn't deliver; any advice about health, money, or law; the hook is over 9 words. Minor style issues are not a reason to fail.`;
}

export const FOLLOWUP_SYSTEM = ANGLE_SYSTEM;

// The argue-about topic class (hot.ts, from 28 Nov 2026). Map Shorts that break out ask about
// things viewers already have a feeling about: money in their pocket, brands and games they use,
// their country against a rival, records their country holds. Our indicator questions ("which
// country has the most service jobs") all stalled near 1,000 views on YouTube and Instagram alike.
export function hotAngleUser(winners: string, datasets: string, recent: string, count = 3): string {
  return `Map and country Shorts that are winning on YouTube right now (title | views | views compared with that channel's usual):
${winners}
Datasets you may use (id | title | unit | latest_year | countries | line some countries cross):
${datasets}
Already published or queued (do not repeat these angles or close variants):
${recent}
Propose ${count} angles for videos people will argue about in the comments. Rules:
- About something the viewer already has a feeling about: money in their own pocket, things they buy or use (phones, games, food, drink, travel), their country against a rival or a famous country, a record their country could hold. Never a dry statistic for its own sake.
- Borrow the TOPIC or the feeling of a winning Short above when one of our datasets can honestly prove it; never copy its wording.
- Good shapes: "The ONLY countries richer than X", "Every country where tourists outnumber locals" (only with a dataset that has a line), "Which country beats the US at X", "Where an iPhone costs the most days of work".
- Every video still ranks countries from the HIGHEST value of its dataset down and reveals the #1, so the question must be answered by the country with the highest value, in the dataset's own terms. No questions about the lowest, cheapest, least or fewest.
- No war, religion, elections, tragedies, or mocking poor countries.
Formats: MAP_REVEAL (world map fills in, twist revealed) or GUESS (three options, then the answer).
Return JSON only:
{"angles":[{
 "dataset_id": "...",
 "question": "the viewer-facing question or claim, max 9 words",
 "expected_twist": "the result you expect and why people will argue about it, max 25 words",
 "format": "MAP_REVEAL|GUESS",
 "trend_link": "the winning Short's title it borrows from, or null",
 "scores": {"curiosity":1,"shareability":1,"comment_bait":1,"evergreen":1}
}]}`;
}
