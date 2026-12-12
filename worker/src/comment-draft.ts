// Paste-ready replies to viewer comments, in Niko's style (see README "Comment replies").
// Pure functions, no database or network, so every rule here can be tried on its own.
//
// Every number in a reply comes from the video's own facts (the same ranking the video showed).
// The language model only sorts a comment and may word a reply to a general question; any number
// it writes that is not in the facts throws its reply away.
import countries from 'i18n-iso-countries';
import en from 'i18n-iso-countries/langs/en.json' with { type: 'json' };
import { bottomTieOf, type Facts, type RankRow } from './facts.js';
import type { CatalogEntry } from './data/catalog.js';
import { countryName } from './data/countries.js';
import type { Opening } from '../remotion/types.js';

countries.registerLocale(en as any);

export type CommentKind = 'question' | 'correction' | 'critical' | 'praise' | 'spam' | 'other';
export const KINDS: CommentKind[] = ['question', 'correction', 'critical', 'praise', 'spam', 'other'];

export interface Draft {
  kind: CommentKind;
  countries: string[];   // ISO3 codes the comment names
  reply?: string;        // paste-ready text; absent when the action is not a reply
  action: string;        // the one thing to do, e.g. "Reply with this" or "Heart it. No reply needed."
}

type Unit = Pick<CatalogEntry, 'prefix' | 'suffix' | 'unit' | 'sourceName'>;

// ---------- finding the countries a comment names ----------

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[’']/g, "'");

// Extra names people type, and demonyms ("as a Dane", "Danish here").
const EXTRA: Record<string, string> = {
  'united states': 'USA', 'america': 'USA', 'american': 'USA', 'americans': 'USA', 'the states': 'USA',
  'britain': 'GBR', 'great britain': 'GBR', 'england': 'GBR', 'scotland': 'GBR', 'wales': 'GBR', 'british': 'GBR', 'english': 'GBR', 'scottish': 'GBR', 'welsh': 'GBR',
  'holland': 'NLD', 'dutch': 'NLD', 'czech republic': 'CZE', 'czech': 'CZE', 'ivory coast': 'CIV', 'burma': 'MMR',
  'south korea': 'KOR', 'korea': 'KOR', 'north korea': 'PRK', 'russia': 'RUS', 'iran': 'IRN', 'syria': 'SYR', 'vietnam': 'VNM',
  'laos': 'LAO', 'bolivia': 'BOL', 'venezuela': 'VEN', 'tanzania': 'TZA', 'dr congo': 'COD', 'drc': 'COD', 'moldova': 'MDA',
  'taiwan': 'TWN', 'turkey': 'TUR', 'turkiye': 'TUR', 'uae': 'ARE', 'emirates': 'ARE', 'palestine': 'PSE', 'cape verde': 'CPV', 'eswatini': 'SWZ', 'swaziland': 'SWZ',
  'danish': 'DNK', 'dane': 'DNK', 'german': 'DEU', 'germans': 'DEU', 'french': 'FRA', 'indian': 'IND', 'indians': 'IND', 'chinese': 'CHN', 'japanese': 'JPN',
  'canadian': 'CAN', 'canadians': 'CAN', 'australian': 'AUS', 'aussie': 'AUS', 'brazilian': 'BRA', 'mexican': 'MEX', 'swedish': 'SWE', 'swede': 'SWE',
  'norwegian': 'NOR', 'finnish': 'FIN', 'italian': 'ITA', 'spanish': 'ESP', 'polish': 'POL', 'russian': 'RUS', 'turkish': 'TUR', 'korean': 'KOR',
  'pakistani': 'PAK', 'nigerian': 'NGA', 'filipino': 'PHL', 'filipina': 'PHL', 'philippines': 'PHL', 'indonesian': 'IDN', 'irish': 'IRL', 'swiss': 'CHE',
  'portuguese': 'PRT', 'greek': 'GRC', 'egyptian': 'EGY', 'vietnamese': 'VNM', 'thai': 'THA', 'ukrainian': 'UKR', 'romanian': 'ROU', 'kenyan': 'KEN',
  'south african': 'ZAF', 'argentinian': 'ARG', 'argentine': 'ARG', 'colombian': 'COL', 'chilean': 'CHL', 'peruvian': 'PER', 'iranian': 'IRN',
  'israeli': 'ISR', 'saudi': 'SAU', 'saudi arabia': 'SAU', 'bangladeshi': 'BGD', 'malaysian': 'MYS', 'singaporean': 'SGP', 'austrian': 'AUT',
  'belgian': 'BEL', 'hungarian': 'HUN', 'icelandic': 'ISL', 'new zealander': 'NZL', 'estonian': 'EST', 'latvian': 'LVA', 'lithuanian': 'LTU',
  'croatian': 'HRV', 'serbian': 'SRB', 'bulgarian': 'BGR', 'slovak': 'SVK', 'slovenian': 'SVN', 'moroccan': 'MAR', 'algerian': 'DZA',
  'ethiopian': 'ETH', 'ghanaian': 'GHA', 'qatari': 'QAT', 'kuwaiti': 'KWT', 'nepali': 'NPL', 'sri lankan': 'LKA', 'cuban': 'CUB',
  // Own-language names viewers cheer with ("PILIPINAS 🇵🇭", "Deutschland").
  'pilipinas': 'PHL', 'pinas': 'PHL', 'pinoy': 'PHL', 'pinay': 'PHL', 'deutschland': 'DEU', 'espana': 'ESP', 'italia': 'ITA', 'brasil': 'BRA',
  'nippon': 'JPN', 'nihon': 'JPN', 'bharat': 'IND', 'hindustan': 'IND', 'sverige': 'SWE', 'norge': 'NOR', 'danmark': 'DNK', 'suomi': 'FIN',
  'polska': 'POL', 'hellas': 'GRC', 'magyarorszag': 'HUN', 'hrvatska': 'HRV', 'srbija': 'SRB', 'eesti': 'EST', 'latvija': 'LVA', 'lietuva': 'LTU',
  'osterreich': 'AUT', 'schweiz': 'CHE', 'suisse': 'CHE', 'belgie': 'BEL', 'nederland': 'NLD', 'ceska': 'CZE', 'cesko': 'CZE', 'slovensko': 'SVK',
  'rossiya': 'RUS', 'ukraina': 'UKR', 'misr': 'EGY', 'naija': 'NGA', 'aotearoa': 'NZL', 'zhongguo': 'CHN', 'hanguk': 'KOR', 'malaya': 'MYS',
  'viet nam': 'VNM', 'saudia': 'SAU', 'pakistan zindabad': 'PAK',
};
// Codes only count in capitals, so "us" (the pronoun) is never read as the USA.
const CODES: Record<string, string> = { US: 'USA', USA: 'USA', 'U.S.': 'USA', 'U.S.A.': 'USA', UK: 'GBR', 'U.K.': 'GBR', UAE: 'ARE', DRC: 'COD', KSA: 'SAU', NZ: 'NZL' };

let aliasList: [string, string][] | undefined;
function aliases(): [string, string][] {
  if (aliasList) return aliasList;
  const map = new Map<string, string>();
  const all = countries.getNames('en', { select: 'all' }) as Record<string, string[]>;
  for (const [a2, names] of Object.entries(all)) {
    const iso3 = countries.alpha2ToAlpha3(a2);
    if (!iso3) continue;
    for (const n of [...names, countryName(iso3)]) {
      const k = norm(n).replace(/\s*\(.*\)$/, '').replace(/,.*$/, '').replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
      // Very short names ("Chad" is fine, but nothing under 4 letters) would match ordinary words.
      if (k.length >= 4 && !map.has(k)) map.set(k, iso3);
    }
  }
  for (const [k, v] of Object.entries(EXTRA)) map.set(k, v);
  // "Georgia", "Jordan" and "Chad" can be names; they still count, a wrong match only adds a line.
  aliasList = [...map.entries()].sort((a, b) => b[0].length - a[0].length); // longest first: "South Sudan" before "Sudan"
  return aliasList;
}

// Flag emojis are two regional-indicator letters: 🇵🇭 = "PH". England/Scotland/Wales flags are tag
// sequences on 🏴 and count as the UK.
export function flagCountries(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/([\u{1F1E6}-\u{1F1FF}])([\u{1F1E6}-\u{1F1FF}])/gu)) {
    const a2 = String.fromCharCode(m[1].codePointAt(0)! - 0x1f1e6 + 65, m[2].codePointAt(0)! - 0x1f1e6 + 65);
    const iso = countries.alpha2ToAlpha3(a2 === 'UK' ? 'GB' : a2);
    if (iso && !out.includes(iso)) out.push(iso);
  }
  if (/\u{1F3F4}\u{E0067}\u{E0062}/u.test(text) && !out.includes('GBR')) out.push('GBR');
  return out;
}

// "PILIPINASS", "Brazilllll": cheering stretches letters. Doubled letters are squeezed on both sides.
const squeeze = (s: string) => s.replace(/([a-z])\1+/g, '$1');

// `loose` (viewer comments only): also flag emojis and stretched names. Scripts and QA stay strict.
export function findCountries(text: string, loose = false): string[] {
  const found: string[] = [];
  const add = (iso: string) => { if (!found.includes(iso)) found.push(iso); };
  for (const [code, iso] of Object.entries(CODES)) {
    const re = new RegExp(`(^|[^A-Za-z.])${code.replace(/\./g, '\\.')}(?![A-Za-z])`);
    if (re.test(text)) add(iso);
  }
  let t = ` ${norm(text).replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ')} `;
  const hits: { at: number; iso: string }[] = [];
  for (const [name, iso] of aliases()) {
    const needle = ` ${name} `;
    let at = t.indexOf(needle);
    while (at >= 0) {
      hits.push({ at, iso });
      t = t.slice(0, at) + ' ' + '#'.repeat(name.length) + ' ' + t.slice(at + needle.length); // so "Sudan" can't match inside "South Sudan"
      at = t.indexOf(needle);
    }
    // Possessives: "Denmark's".
    const poss = ` ${name}'s `;
    if (t.includes(poss)) hits.push({ at: t.indexOf(poss), iso });
  }
  for (const h of hits.sort((a, b) => a.at - b.at)) add(h.iso);
  if (loose) {
    // Words left over after the exact pass, compared with doubled letters squeezed out.
    const words = t.split(' ').filter((w) => w.length >= 4 && !w.startsWith('#'));
    const squeezed = new Map<string, string>();
    for (const [name, iso] of aliases()) if (!name.includes(' ')) { const k = squeeze(name); if (k.length >= 4 && !squeezed.has(k)) squeezed.set(k, iso); }
    for (const w of words) { const iso = squeezed.get(squeeze(w)); if (iso) add(iso); }
    for (const iso of flagCountries(text)) add(iso);
  }
  return found;
}

// ---------- wording ----------

export function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${n}${s}`;
}

// "World Bank WDI / ILO" -> "World Bank": viewers know the big name, not the agency behind it.
export function shortSource(sourceName: string): string {
  return sourceName.split('/')[0].replace(/\bWDI\b/, '').replace(/\s+/g, ' ').trim();
}

// The words after a value: "$347" + "of US-priced goods", "4.1%" + "of GDP", "1.45" + "children per woman".
export function unitTail(u: Pick<Unit, 'prefix' | 'suffix' | 'unit'>): string {
  const unit = u.unit.replace(/\s*\(.*\)\s*$/, '').trim(); // "index points (0 to 1)" -> "index points"
  if (u.suffix?.trim() === '%') return unit.replace(/^percent\b\s*/i, '');
  if (u.suffix && /[a-z]/i.test(u.suffix)) return ''; // " years", " hours" already say it
  if (u.prefix === '$') return unit.replace(/^(international\s+)?dollars?\b\s*/i, '');
  return unit;
}

function valueText(r: RankRow, u: Unit): string {
  const tail = unitTail(u);
  return tail ? `${r.display} ${tail}` : r.display;
}

function listJoin(xs: string[]): string {
  return xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;
}

// "Tax revenue" -> "tax revenue", but a name stays: "Human Development Index".
const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) && !/^[A-Z][a-z]+ [A-Z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);
const finish = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/[.]+$/, ''); // Niko leaves off the final full stop

// The top of the ranking is the payoff of the quiz Shorts ("which country ranks highest?"), and
// people read the comments before the video ends. A reply never volunteers these countries or their
// rank or value. A country the viewer names themselves is always answered plainly, even the winner:
// "China" under the wheat video gets "China is #1", never a dodge. SCALE videos are not quizzes, so
// nothing is hidden there.
export const HIDDEN_TOP = 3;
const hiddenRows = (facts: Facts, hide: boolean) => (hide ? facts.ranking.filter((r) => r.rank <= HIDDEN_TOP) : []);

// The shared lowest value, also for videos made before facts carried it.
const tieOf = (facts: Facts) => facts.bottom_tie ?? bottomTieOf(facts.ranking ?? []);

// "Same World Bank data (2024): ..." plus a line to compare with, like Niko's own reply.
export function countryReply(facts: Facts, u: Unit, isos: string[], opener: string, hide = true): string | undefined {
  const rows = isos.map((iso) => facts.ranking.find((r) => r.iso3 === iso)).filter((r): r is RankRow => !!r);
  const missing = isos.filter((iso) => !facts.ranking.some((r) => r.iso3 === iso)).map((iso) => countryName(iso));
  if (!rows.length && !missing.length) return undefined;
  const n = facts.countries_count || facts.ranking.length;
  const name = shortSource(u.sourceName);
  const src = `Same ${name} ${/\bdata$/i.test(name) ? 'numbers' : 'data'} (${facts.year_text})`;
  const parts: string[] = [];
  // Only the top countries the viewer did NOT name stay secret.
  const secret = new Set(hiddenRows(facts, hide).map((r) => r.iso3).filter((iso) => !isos.includes(iso)));
  const shown = rows.sort((a, b) => a.rank - b.rank).slice(0, 4); // highest first, as in Niko's reply
  // Inside a shared lowest value (most countries at 0% nuclear) a rank number means nothing.
  const tie = tieOf(facts);
  const tied = (r: RankRow) => !!tie && r.display === tie.display;
  if (shown.length === 1) {
    const r = shown[0];
    parts.push(tied(r)
      ? `${src}: ${r.name} is one of ${tie!.count} countries at ${valueText(r, u)}`
      : r.rank === 1
        ? `${src}: ${r.name} is #1 of ${n} at ${valueText(r, u)}`
        : `${src}: ${r.name} is ${ordinal(r.rank)} highest of ${n} at ${valueText(r, u)}`);
  } else if (shown.length > 1) {
    const items = shown.map((r, i) => `${r.name} ${tied(r) ? '' : `${ordinal(r.rank)} `}at ${i === 0 ? valueText(r, u) : r.display}`);
    parts.push(`${src}, out of ${n} countries: ${listJoin(items)}`);
  }
  if (missing.length) parts.push(`${listJoin(missing.slice(0, 3))} ${missing.length > 1 ? "aren't" : "isn't"} in this ${facts.year_text} data`);
  if (shown.length) {
    const usa = facts.ranking.find((r) => r.iso3 === 'USA');
    if (usa && !isos.includes('USA') && !secret.has('USA') && !tied(usa)) parts.push(`The US is ${ordinal(usa.rank)} at ${valueText(usa, u)}`);
    else if (tieOf(facts)?.median_at_floor) parts.push(`Only ${tieOf(facts)!.above} of ${n} countries are above ${tieOf(facts)!.display}`);
    else parts.push(`The world median is ${facts.world_median}`);
  }
  if (!shown.length) parts[0] = `${src}: ${parts[0]}`;
  return finish(`${opener} ${parts.join('. ')}`);
}

// What the map counts, for critical or political comments: no rebuttal, no numbers.
export function metricLine(facts: Facts, u: Unit): string {
  return finish(`Fair point. The map only shows ${lowerFirst(facts.title)} (${facts.unit}), ${shortSource(u.sourceName)} data (${facts.year_text})`);
}

export function sourceReply(facts: Facts, u: Unit): string {
  return finish(`Good question! It's ${shortSource(u.sourceName)} data (${facts.year_text}): ${lowerFirst(facts.title)}, in ${facts.unit}, for ${facts.countries_count} countries`);
}

// ---------- internet slang ----------

// Short forms viewers type, written out, so neither the rules nor the model read "Fym" as a name.
export const SLANG: Record<string, string> = {
  fym: 'what do you mean', wdym: 'what do you mean', wym: 'what do you mean', wdum: 'what do you mean',
  idk: "I don't know", idgi: "I don't get it", idc: "I don't care", dk: "don't know",
  ngl: 'not gonna lie', tbh: 'to be honest', imo: 'in my opinion', imho: 'in my opinion', fr: 'for real', frfr: 'for real',
  smh: 'shaking my head', rn: 'right now', bc: 'because', cuz: 'because', coz: 'because', bcs: 'because',
  ur: 'your', pls: 'please', plz: 'please', thx: 'thanks', ty: 'thank you',
  ppl: 'people', tho: 'though', nvm: 'never mind', iirc: 'if I remember correctly', afaik: 'as far as I know',
  wtf: 'what the', wth: 'what the', istg: 'I swear', icl: "I can't lie", lowkey: 'kind of', highkey: 'really',
  dont: "don't", doesnt: "doesn't", isnt: "isn't", whats: "what's", wats: "what's", wat: 'what', wut: 'what',
  lol: '', lmao: '', lmfao: '', rofl: '', bruh: '', bro: '',
};

// The comment with slang written out. Original words stay where nothing matches.
export function plainText(text: string): string {
  return text
    .replace(/[A-Za-z]+/g, (w) => (Object.hasOwn(SLANG, w.toLowerCase()) ? SLANG[w.toLowerCase()] : w))
    .replace(/\s+/g, ' ')
    .trim();
}

// The slang words a comment uses, so a reply that repeats one back ("FYM is not a country") is caught.
export function slangIn(text: string): string[] {
  return [...new Set((text.match(/[A-Za-z]+/g) ?? []).map((w) => w.toLowerCase()).filter((w) => w.length >= 2 && Object.hasOwn(SLANG, w)))];
}

// "What do you mean by index points", "what is HDI", "I'm so confused": the viewer doesn't get the metric or its unit.
export function asksMeaning(text: string): boolean {
  const t = plainText(text).toLowerCase();
  return /\bwhat (do|does) (you|they|it|that|this|\w+(?: \w+)?) mean\b|\bwhat (do|does) .{1,40} (mean|stand for)\b|\bmeaning of\b|\b(what'?s|what is|what are) (an? |the |these |those )?(index|hdi|gini|ppp|gdp|gni|points?|international dollars?|teu|terawatt|kilowatt|co2|co₂)/.test(t)
    || /\bwhat .{0,30}\b(means?|is that)\b/.test(t)
    || /\b(confus(ed|ing)|don'?t (get|understand)|do not (get|understand)|doesn'?t make sense|makes no sense|lost me)\b/.test(t);
}

// ---------- what the metric means, in plain words ----------

// Datasets whose name or unit needs explaining. Everything else is explained from its title and unit.
const MEANING: Record<string, string> = {
  owid_hdi: 'The index points are the Human Development Index (HDI) score: a UN score from 0 to 1 that combines life expectancy, years of schooling and income per person. Closer to 1 means more developed',
  wb_gini: 'The Gini index scores income inequality from 0 to 100: 0 would mean everyone earns the same, and a higher number means incomes are more unequal',
  wb_gni_pc_atlas: "It's the income earned by a country's residents (GNI) divided by its population, in US dollars. The Atlas method smooths out swings in exchange rates",
  wb_gdp_pc_ppp: "It's the value of everything a country produces in a year divided by its population, in international dollars: dollars adjusted for local prices, so one buys the same amount everywhere",
  wb_gdp_ppp: "It's the value of everything a country produces in a year, in international dollars: dollars adjusted for local prices, so one buys the same amount everywhere",
  owid_gdp_pc_maddison: "It's the value of everything a country produces in a year divided by its population, in international dollars: dollars adjusted for local prices and inflation, so years and countries compare fairly",
  wb_100_dollars: "It's how much $100 changed into local money buys there, priced as if you bought the same things in the US. Above $100 means the country is cheaper than the US",
  wb_price_level: "It's how expensive the same basket of goods is compared with the US. 100% means the same as the US, 50% means half the price",
  owid_median_income: 'Half the people live on less than this per day, after taxes and benefits, in dollars adjusted for local prices',
  owid_extreme_poverty: "It's the share of people living on less than $3 a day, in dollars adjusted for local prices",
  owid_productivity: "It's how much a worker produces in one hour of work, on average, in dollars adjusted for local prices",
  wb_birth_rate: "It's how many babies are born in a year for every 1,000 people who live there, counting everyone, not just mothers",
  wb_fertility: "It's how many children a woman would have on average over her life at today's birth rates. About 2.1 keeps a population stable",
  wb_tertiary: "It's everyone enrolled in college or university as a share of the people at college age. It can pass 100% because older students count too",
  wb_mobile_subs: "It's active mobile phone subscriptions per 100 people. It can pass 100 because many people have more than one SIM card",
  owid_ghg_pc: "It's all greenhouse gases a country emits per person, with methane and the others converted to the amount of CO₂ that would warm the planet as much",
  wb_container_traffic: "It's how many shipping containers a country's ports handle, counted in TEU: one standard 20-foot container",
  owid_oil_production: "It's how much oil a country produces, measured by the energy in it. One terawatt-hour is a billion kilowatt-hours",
  owid_coal_production: "It's how much coal a country produces, measured by the energy in it. One terawatt-hour is a billion kilowatt-hours",
  owid_gas_production: "It's how much natural gas a country produces, measured by the energy in it. One terawatt-hour is a billion kilowatt-hours",
  owid_co2_cumulative: "It's all the CO₂ a country has emitted from burning fossil fuels and making cement, added up since records began",
  wb_infant_mortality: "It's how many babies out of every 1,000 born alive die before their first birthday",
  wb_child_mortality: "It's how many children out of every 1,000 born alive die before their fifth birthday",
};

export function metricMeaning(facts: Facts, u: Unit): string {
  const known = MEANING[facts.dataset_id];
  if (known) return known;
  const what = lowerFirst(facts.title);
  if (/percent of GDP/i.test(facts.unit)) return `It's ${what} as a share of GDP, the value of everything the country produces in a year`;
  if (/international dollars/i.test(facts.unit)) return `It's ${what} in international dollars: dollars adjusted for local prices, so one buys the same amount everywhere`;
  return `It's ${what}, measured in ${facts.unit}`;
}

// For "what do you mean by index points": say what the number is and where it's from. Never the
// top of the ranking: that is the answer to the video's question.
export function meaningReply(facts: Facts, u: Unit): string {
  return finish(`Good question! ${metricMeaning(facts, u)}. The data is from ${shortSource(u.sourceName)} (${facts.year_text})`);
}

// For a remark that does maths with the number: what it counts, and the median the video showed,
// as "1 in N" when the unit is per 1,000 people.
export function mathsReply(facts: Facts, u: Unit): string {
  const oneIn = oneInLine(facts);
  return finish(`Thanks for watching! ${metricMeaning(facts, u)}. Same ${shortSource(u.sourceName)} data (${facts.year_text}): the world median is ${facts.world_median}${oneIn ? `${/^[\d.,]+$/.test(facts.world_median.trim()) ? ' per 1,000' : ''}, ${oneIn}` : ''}`);
}

// "about 1 in 54 people a year" for a per-1,000-people median, else undefined.
export function oneInLine(facts: Facts): string | undefined {
  if (!/per 1,?000 people/i.test(facts.unit) || facts.bottom_tie?.median_at_floor) return undefined;
  const v = Number(String(facts.world_median).replace(/,/g, '').match(/\d+(?:\.\d+)?/)?.[0]);
  if (!v || v <= 0 || v >= 1000) return undefined;
  return `about 1 in ${Math.round(1000 / v)} people a year`;
}

// ---------- sorting a comment without the model ----------

// Political bait about groups of people ("end all aid to Africa if they can't keep it in their
// pants"). Niko doesn't argue or defend, and "Fair point." would read as agreeing, so no reply.
export function isBait(text: string): boolean {
  const t = plainText(text).toLowerCase();
  return /\b(aid|welfare|handouts?|taxpayers?|pants|breed(ing|ers?)?|immigra\w*|migrants?|deport\w*|invaders?|third[- ]world|shithole\w*|savages?|primitive|race|racis\w*|religio\w*|islam\w*|muslims?|jews?|christians?|colonis\w*|coloniz\w*)\b/.test(t);
}

// A remark that does maths with the video's number ("that's basically 1 in 34 people"): it
// deserves a reply that says what the number counts, not just a heart.
export function doesMaths(text: string): boolean {
  const t = plainText(text).toLowerCase();
  return /\d/.test(t) && /\b\d[\d,.]*\s*(in|out of|per)\s*\d|\bbasically\b|\bmeans\b|\bpercent\b|%/.test(t);
}

export function guessKind(text: string): CommentKind {
  const t = plainText(text).toLowerCase();
  if (/https?:\/\/|www\.|t\.me\/|whatsapp|telegram|check (out )?my (channel|page)|sub(scribe)? to (me|my)|crypto|forex|investment advice/.test(t)) return 'spam';
  if (/\b(propaganda|biased|bias|fake|lies|lying|bs|bullshit|nonsense|garbage|stupid|slavery|agenda|woke)\b/.test(t)) return 'critical';
  if (/\b(wrong|incorrect|mistake|error|not true|isn't true|that's not|should be|actually)\b/.test(t)) return 'correction';
  if (/\?|^(what|how|why|where|which|who|when|is|are|does|do|can|could|would)\b/.test(t.trim()) || asksMeaning(text)) return 'question';
  if (/\b(great|love|nice|awesome|amazing|cool|interesting|wow|thanks|thank you|good)\b/.test(t)) return 'praise';
  return 'other';
}

// ---------- the model's suggestion, checked ----------

const NUM = /\d[\d,]*(?:\.\d+)?/g;
const cleanNum = (s: string) => s.replace(/,/g, '').replace(/\.0+$/, '');

// Every number the reply may use: the lines in the fact sheet the model was shown.
// With `hide`, the top of the ranking is left out, so the model can't give the answer away.
export function factSheet(facts: Facts, u: Unit, hide = true, opening?: Opening): string[] {
  const n = facts.countries_count || facts.ranking.length;
  const tie = tieOf(facts);
  const from = hide ? HIDDEN_TOP : 0;
  const lines = [
    `Metric: ${facts.title} (${facts.unit}), ${shortSource(u.sourceName)} data, year ${facts.year_text}, ${n} countries ranked, highest first`,
    `Meaning: ${metricMeaning(facts, u)}`,
    tie?.median_at_floor
      ? `Only ${tie.above} of ${n} countries are above ${tie.display} (so there is no meaningful median)`
      : `World median: ${facts.world_median}${oneInLine(facts) ? ` (${oneInLine(facts)})` : ''}`,
    ...(tie ? [`${tie.count} countries are tied at ${tie.display}: none of them is "last" and their rank numbers mean nothing; never call one of them last or lowest or give its rank`] : []),
    ...(hide ? [`#1 to #${HIDDEN_TOP}: secret (the answer to the video's question). Never name, hint at or rank them`] : []),
    ...facts.ranking.slice(from, from + 5).map((r) => `#${r.rank} ${r.name}: ${r.display}`),
    ...facts.ranking.slice(-3).map((r) => `#${r.rank} ${r.name}: ${r.display}`),
  ];
  const usa = facts.ranking.find((r) => r.iso3 === 'USA');
  if (usa && usa.rank > from + 5 && usa.rank <= n - 3) lines.push(`#${usa.rank} United States: ${usa.display}`);
  const anchor = opening && facts.ranking.find((r) => r.iso3 === opening.iso);
  if (anchor) lines.push(`Opening: the video starts on ${anchor.name} with "Only ${ordinal(anchor.rank)}" and a big #${anchor.rank} badge: ${anchor.name} is #${anchor.rank} at ${anchor.display}, lower than many viewers expect. "Only ${ordinal(anchor.rank)}" and "rank ${anchor.rank}" mean this, never the answer`);
  return lines;
}

export const EMOJI = /\p{Extended_Pictographic}/u;
const TEASER = /\b(next video|future video|new video|upcoming|stay tuned|coming soon|subscribe|make a video|part 2|follow for)\b/i;

// Why a model-written reply can't be sent, or undefined if it can.
export function replyProblem(reply: string, sheet: string[], comment = '', secret: string[] = []): string | undefined {
  if (!reply.trim()) return 'empty';
  const spoiled = secret.find((name) => reply.toLowerCase().includes(name.toLowerCase()));
  if (spoiled) return `gives away the answer (${spoiled})`;
  if (secret.length && /\b(highest|top|first|1st|number one|#1|wins?|winner|leads?)\b/i.test(reply)) return 'talks about the top of the ranking';
  if (/\bnot an? (country|place|nation)\b/i.test(reply)) return 'talks about a country nobody named';
  const echoed = slangIn(comment).find((w) => w.length >= 3 && new RegExp(`\\b${w}\\b`, 'i').test(reply));
  if (echoed) return `repeats the slang "${echoed}" instead of answering`;
  if (/@viewer|\[link\]/i.test(reply)) return 'copies a hidden name or link';
  if (EMOJI.test(reply)) return 'emoji';
  if (TEASER.test(reply)) return 'teaser or promise';
  if (reply.split(/\s+/).length > 45) return 'too long';
  const allowed = new Set(sheet.join(' ').match(NUM)?.map(cleanNum) ?? []);
  for (const raw of reply.match(NUM) ?? []) {
    if (!allowed.has(cleanNum(raw))) return `number ${raw} is not in the video's data`;
  }
  return undefined;
}

export interface ModelView { kind?: string; countries?: string[]; reply?: string }

// What the video itself showed, so a reply can explain its own words ("what does ONLY rank 10 mean").
export interface VideoText { opening?: Opening; lines?: string[] }

// ---------- replies to our own replies ----------

// A comment that answers one of our replies: `ours` is our latest reply before it, `theirs` the
// viewer's first comment in the thread (absent when the thread starts with our own comment).
export interface ThreadContext { ours: string; theirs?: string }

// The words of a reply, lower case, for comparing two replies.
const words = (s: string) => norm(s).replace(/[^a-z0-9.' ]+/g, ' ').split(/\s+/).filter(Boolean);

// Why a follow-up reply would read like a form letter, or undefined if it reads like a conversation.
// 12 Dec 2026: "ok. Thanks. But being 'only' 10th is still top of the pips!" got "Thanks for watching!
// Same Our World in Data numbers (2025): United States is 10th highest of 175 ..." again.
export function followUpProblem(reply: string, ours: string): string | undefined {
  if (/\bthanks for watching\b/i.test(reply)) return 'says "Thanks for watching" in a conversation';
  if (/\bsame\b.{0,40}\b(data|numbers)\b/i.test(reply)) return 'repeats the source line';
  const a = words(reply);
  const b = ` ${words(ours).join(' ')} `;
  for (let i = 0; i + 5 <= a.length; i++) {
    if (b.includes(` ${a.slice(i, i + 5).join(' ')} `)) return 'repeats our earlier reply';
  }
  return undefined;
}

// The plain fallback when the model can't word a follow-up: agree with the point about a country's
// place and put its value next to the world median, in one sentence our earlier reply didn't use.
export function followUpReply(facts: Facts, u: Unit, isos: string[]): string | undefined {
  const iso = isos.find((x) => facts.ranking.some((r) => r.iso3 === x));
  const r = iso && facts.ranking.find((x) => x.iso3 === iso);
  const tie = tieOf(facts);
  if (!r || tie?.median_at_floor || (tie && r.display === tie.display)) return undefined;
  const vals = facts.ranking.map((x) => x.value).sort((a, b) => a - b);
  const mid = vals.length % 2 ? vals[(vals.length - 1) / 2] : (vals[vals.length / 2 - 1] + vals[vals.length / 2]) / 2;
  const times = mid > 0 ? r.value / mid : 0;
  const who = inSentence(r.iso3, r.name);
  const per = /\bper (person|capita)\b/i.test(facts.title) ? ' a person' : '';
  const compare = times >= 2
    ? `${times >= 3 ? `more than ${Math.floor(times)}` : 'about 2'} times the world median of ${facts.world_median}`
    : times > 1 ? `above the world median of ${facts.world_median}` : `below the world median of ${facts.world_median}`;
  const head = times > 1 ? 'Very true!' : 'Fair point!';
  return finish(`${head} At ${valueText(r, u)}${per}, ${who} is still ${compare}`);
}

// ---------- answering every question in a comment ----------

// The separate questions in a comment: "Why don't you say if it's per capita? And what does ONLY
// rank 10 mean???" is two. A comment with no question sentence counts as one.
export function questionsIn(text: string): string[] {
  const t = plainText(text);
  const pieces = t.split(/(?<=[?!.])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  const qs = pieces.filter((x) => /\?/.test(x) || /^(and |but |so |also |plus )?(what|how|why|where|which|who|when|is|are|does|do|did|can|could|would|should|will|isn't|aren't|don't|doesn't)\b/i.test(x) || asksMeaning(x));
  return qs.length ? qs : [t];
}

// "Is it per capita or per country or per square mile?": which kind of number the map shows.
export function asksPerWhat(text: string): boolean {
  const t = plainText(text).toLowerCase();
  return /\bper\s?(capita|person|head|people|country|countries|square|sq|km|mile|area)\b|\bpercountry\b|\btotal or\b|\bor (in )?total\b|\bin total\b/.test(t);
}

// "What does ONLY rank 10 mean", "why only 10th", "#10?": the viewer asks about the rank strip
// opening ("America? Only 10th"), which names a famous country's place, not the answer.
export function asksAboutOpening(text: string, o?: Opening): boolean {
  if (!o) return false;
  const t = plainText(text).toLowerCase();
  const rank = new RegExp(`(^|[^\\d.,])#?${o.rank}(st|nd|rd|th)?(?![\\d.,]*\\d)`);
  if (!rank.test(t)) return false;
  return /\bonly\b/.test(t) || /(#|\brank(ed)?|\bplace|\bnumber|\bspot)\s*\d/.test(t) || new RegExp(`\\b${ordinal(o.rank)}\\b`).test(t);
}

// "the US" and "the UK" read naturally mid-sentence; other countries by name.
const inSentence = (iso: string, name: string) => (iso === 'USA' ? 'the US' : iso === 'GBR' ? 'the UK' : name);

// What the opening's "Only 10th" means: the famous country it starts on, and its real place.
export function openingLine(facts: Facts, u: Unit, o: Opening): string | undefined {
  const r = facts.ranking.find((x) => x.iso3 === o.iso);
  if (!r) return undefined;
  const n = facts.countries_count || facts.ranking.length;
  return `"Only ${ordinal(o.rank)}" is about ${inSentence(r.iso3, r.name)}: many people expect it at the very top, but it is ${ordinal(r.rank)} of ${n} countries at ${valueText(r, u)}`;
}

// The plain answer to "per capita or per country?", when the title or unit says it.
function perWhatLine(facts: Facts, u: Unit): string {
  const per = facts.title.match(/\bper (person|capita|worker|woman)\b/i)?.[0] ?? facts.unit.match(/\bper (person|1,?000 people|100 people|woman|worker)\b/i)?.[0];
  if (!per) return metricMeaning(facts, u);
  return `It's ${per.toLowerCase()}, not per country or per area: ${lowerFirst(facts.title)}, in ${facts.unit}`;
}

type Part = 'meaning' | 'perwhat' | 'opening' | 'countries';

// One answer per question, from fixed text and the video's own numbers. `open` counts the
// questions no rule could answer (those need the model's reply).
export function questionParts(text: string, isos: string[], video?: VideoText): { parts: Part[]; open: number; count: number } {
  const qs = questionsIn(text);
  const parts = new Set<Part>();
  let open = 0;
  for (const s of qs) {
    if (asksAboutOpening(s, video?.opening)) parts.add('opening');
    else if (asksPerWhat(s)) parts.add('perwhat');
    else if (asksMeaning(s)) parts.add('meaning');
    else if (findCountries(s, true).length) parts.add('countries');
    else open++;
  }
  // Countries named outside the question sentences ("Denmark here. Why so low?") still get their
  // numbers, unless the only one is the country the opening is about and that is already explained.
  const others = isos.filter((iso) => !(parts.has('opening') && iso === video?.opening?.iso));
  if (others.length && !parts.has('countries')) {
    parts.add('countries');
    if (open) open--;
  }
  if (parts.has('perwhat')) parts.delete('meaning');
  return { parts: [...parts], open, count: qs.length };
}

// The reply that answers each question in turn, in Niko's style.
export function combinedReply(facts: Facts, u: Unit, isos: string[], parts: Part[], count: number, opening: Opening | undefined, hide: boolean, opener: string): string | undefined {
  const lines: string[] = [];
  if (parts.includes('perwhat')) lines.push(perWhatLine(facts, u));
  if (parts.includes('meaning')) lines.push(metricMeaning(facts, u));
  if (parts.includes('opening') && opening) {
    const l = openingLine(facts, u, opening);
    if (l) lines.push(l);
  }
  const shownIsos = isos.filter((iso) => !(parts.includes('opening') && iso === opening?.iso));
  const country = parts.includes('countries') && shownIsos.length ? countryReply(facts, u, shownIsos, '', hide) : undefined;
  if (!lines.length && !country) return undefined;
  const head = count > 1 && opener === 'Good question!' ? 'Good questions!' : opener;
  const source = country ? '' : `. The data is from ${shortSource(u.sourceName)} (${facts.year_text})`;
  return finish(`${head} ${[...lines, ...(country ? [country] : [])].join('. ')}${source}`);
}

// Puts the deterministic country lookup, the model's view (if any) and the facts together into
// the one action Niko takes. `facts` is missing when the video isn't linked to a job.
// `hide` keeps the top of the ranking out of every reply (all quiz formats; false only for SCALE).
export function draftFor(text: string, facts: Facts | undefined, u: Unit | undefined, model?: ModelView, hide = true, video?: VideoText, thread?: ThreadContext): Draft {
  const meaning = asksMeaning(text);
  let kind: CommentKind = KINDS.includes(model?.kind as CommentKind) ? (model!.kind as CommentKind) : guessKind(text);
  if (meaning && (kind === 'other' || kind === 'praise')) kind = 'question';
  const valid = (iso: string) => countries.isValid(iso) || !!facts?.ranking.some((r) => r.iso3 === iso);
  const isos = [...new Set([...findCountries(text, true), ...(model?.countries ?? []).map((c) => String(c).toUpperCase()).filter(valid)])];
  const heart: Draft = { kind, countries: isos, action: 'Heart it. No reply needed.' };

  if (kind === 'spam') return { kind, countries: isos, action: 'Spam: remove it (⋮ → Remove). No reply.' };
  if (kind !== 'question' && isBait(text)) return { kind: 'critical', countries: isos, action: 'Political bait: no reply and no heart. Leave it.' };
  if (!facts || !u) {
    // Nothing to check numbers against, so no numbers.
    if (kind === 'critical') return { kind, countries: isos, reply: 'Fair point', action: 'Reply with this' };
    return heart;
  }
  if (kind === 'critical') return { kind, countries: isos, reply: metricLine(facts, u), action: 'Reply with this' };
  if (thread) {
    const d = followUpDraft(text, facts, u, model, hide, video, thread, kind, isos);
    if (d) return d;
  }
  // A question comment gets every question answered (11 Dec 2026: "per capita or per country?" AND
  // "what does ONLY rank 10 mean" got only the first answered). Fixed text and the video's own
  // numbers where a rule knows the answer; the model's checked reply when a question is left over.
  if (kind === 'question') {
    const q = questionParts(text, isos, video);
    const winner = facts.ranking.find((r) => r.rank === 1)?.iso3;
    const opener = q.parts.length === 1 && q.parts[0] === 'countries'
      ? openerFor(kind, text, isos.length, !!winner && isos.includes(winner))
      : 'Good question!';
    if (q.open || !q.parts.length) {
      const m = model?.reply ? finish(model.reply) : '';
      const sheet = factSheet(facts, u, hide, video?.opening);
      if (m && !replyProblem(m, sheet, text, hiddenRows(facts, hide).map((r) => r.name))) return { kind, countries: isos, reply: m, action: 'Reply with this' };
    }
    // One plain "what does it mean" keeps its familiar wording.
    if (q.count === 1 && q.parts.length === 1 && q.parts[0] === 'meaning' && !isos.length) return { kind, countries: isos, reply: meaningReply(facts, u), action: 'Reply with this' };
    const reply = combinedReply(facts, u, isos, q.parts, q.count, video?.opening, hide, opener);
    if (reply) return { kind, countries: isos, reply, action: 'Reply with this' };
    return { kind, countries: isos, reply: sourceReply(facts, u), action: 'Reply with this' };
  }
  // "Fym by index points I'm so confused": explain the number in plain words, from fixed text.
  if (meaning && !isos.length) return { kind, countries: isos, reply: meaningReply(facts, u), action: 'Reply with this' };
  if (isos.length) {
    const winner = facts.ranking.find((r) => r.rank === 1)?.iso3;
    const opener = openerFor(kind, text, isos.length, !!winner && isos.includes(winner));
    const reply = countryReply(facts, u, isos, opener, hide);
    if (reply) return { kind, countries: isos, reply, action: 'Reply with this' };
  }
  const maths = (kind === 'other' || kind === 'praise') && doesMaths(text);
  if (kind === 'correction' || maths) {
    const sheet = factSheet(facts, u, hide, video?.opening);
    const m = model?.reply ? finish(model.reply) : '';
    if (m && !replyProblem(m, sheet, text, hiddenRows(facts, hide).map((r) => r.name))) return { kind, countries: isos, reply: m, action: 'Reply with this' };
    if (kind === 'correction') return { kind, countries: isos, reply: metricLine(facts, u), action: 'Reply with this' };
    return { kind, countries: isos, reply: mathsReply(facts, u), action: 'Reply with this' };
  }
  return heart;
}

// A reply to one of our replies is a conversation: answer their actual point in a sentence or two,
// never the stats block we already sent. The model words it (it sees our earlier reply); a fixed
// sentence is the fallback for a point about a country's place; a plain "ok, thanks" gets a heart.
// Returns undefined when the normal rules should answer (a new question or a country we didn't cover).
function followUpDraft(text: string, facts: Facts, u: Unit, model: ModelView | undefined, hide: boolean, video: VideoText | undefined, thread: ThreadContext, kind: CommentKind, isos: string[]): Draft | undefined {
  const sheet = factSheet(facts, u, hide, video?.opening);
  const secret = hiddenRows(facts, hide).map((r) => r.name);
  const m = model?.reply ? finish(model.reply) : '';
  if (m && !replyProblem(m, sheet, text, secret) && !followUpProblem(m, thread.ours)) return { kind, countries: isos, reply: m, action: 'Reply with this' };
  // Countries our earlier reply (or the opening it explained) already covered are the point, not new questions.
  const covered = new Set([...findCountries(thread.ours, true), ...(video?.opening ? [video.opening.iso] : [])]);
  const fresh = isos.filter((iso) => !covered.has(iso));
  const q = kind === 'question' ? questionParts(text, fresh, video) : undefined;
  if (fresh.length || (q && (q.open || q.parts.some((p) => p !== 'opening')))) return undefined;
  // A disagreement is not something to agree with: the normal correction rules answer it.
  if (kind === 'correction') return undefined;
  const about = isos.length ? isos : asksAboutOpening(text, video?.opening) && video?.opening ? [video.opening.iso] : [];
  const coveredInOurs = findCountries(thread.ours, true);
  const point = followUpReply(facts, u, about.length ? about : /\b\d+(st|nd|rd|th)\b|#\d/i.test(text) ? coveredInOurs : []);
  if (point && !followUpProblem(point, thread.ours)) return { kind, countries: isos, reply: point, action: 'Reply with this' };
  return { kind, countries: isos, action: 'Heart it. No reply needed (they answered our reply).' };
}

// A short friendly opener, as in Niko's replies.
// `namesWinner`: the comment names the #1 country, so a guess gets "Spot on!".
export function openerFor(kind: CommentKind, text: string, countries: number, namesWinner = false): string {
  if (kind === 'question') return 'Good question!';
  if (kind === 'correction') return 'Thanks for checking!';
  if (kind === 'praise') return 'Thanks!';
  const pick = /\b(what|how) about\b|\bguess|\bpick|\bmy (vote|bet)\b|\bi (say|think)\b/i.test(text) || text.trim().split(/\s+/).length <= 4;
  if (pick && namesWinner) return 'Spot on!';
  return pick ? (countries > 1 ? 'Good picks!' : 'Good pick!') : 'Thanks for watching!';
}

// ---------- the model prompt (Gemini, Groq as backup: see privacy.md) ----------

// What leaves the server is the comment text only. @handles (other viewers' names) and links are
// masked first (emails too); a masked link still tells the model the comment had one (spam).
export function maskForModel(text: string): string {
  return text
    .replace(/(?:https?:\/\/|www\.)\S+/gi, '[link]')
    .replace(/[\w.+\-]+@[\w\-]+\.[\w.\-]+/g, '[link]')
    .replace(/(^|[^\w@])@[\w.\-]{1,60}/g, '$1@viewer');
}

export function modelPrompt(text: string, title: string, facts: Facts | undefined, u: Unit | undefined, hide = true, video?: VideoText, thread?: ThreadContext): { system: string; user: string } {
  const system = [
    'You sort viewer comments on a YouTube Shorts channel that shows world maps of open data, and you draft short replies.',
    'Answer with JSON only: {"kind": one of "question","correction","critical","praise","spam","other", "countries": [ISO3 codes of every country the comment names or implies, e.g. "Danish" -> "DNK"], "reply": "..."}.',
    'kind: question = asks something; correction = says a number or rank is wrong; critical = attacks the topic, the metric or politics; praise = compliments or reactions; spam = ads, links, self-promotion; other = anything else.',
    'Viewers write internet slang and short forms: read them as meant (fym, wdym and wym = "what do you mean", idk = "I don\'t know", ngl = "not gonna lie", tbh = "to be honest", rn = "right now", u = "you"). Slang is never a country or a name, and the COMMENT line below already has it written out.',
    'Answer EVERY question in the comment, one short sentence each, in the order asked: a comment with two questions gets two answers. If they ask about words from the video (VIDEO SAID, Opening), explain what those words meant.',
    'Answer what the viewer actually asks, in plain words a 12-year-old gets. If they are confused by the metric or its unit (for example "index points"), explain what the number measures using the Meaning line in FACTS. Never comment on their spelling or words, and never say something is not a country.',
    'The video is a quiz: never reveal or hint which countries are at the top of the ranking, and never say who is highest or first.',
    'reply: only for question or correction, or a remark that does maths with the video\'s number (for example "that\'s 1 in 34 people"); otherwise "". At most 45 words. Start with a short friendly opener ("Good question!"). Use only numbers that appear in FACTS, copied exactly. Name the source as in FACTS. No emoji, no hashtags, no promises of future videos, no final full stop. If FACTS cannot answer it, say what the data shows instead.',
    'House style (the channel owner\'s own reply, copy its shape, not its numbers): "Good picks! Same World Bank data (2024): $100 buys about $347 worth of US-priced goods in Vietnam, $343 in Madagascar and $302 in Uganda. That\'s 3 to 3.5 times what it buys in the US". Friendly opener, same source with the year in brackets, numbers highest first, one plain comparison. Never argue or defend.',
    '@viewer and [link] stand for a name and a link that were hidden; never write them in the reply.',
    ...(thread ? [
      'THIS COMMENT ANSWERS OUR EARLIER REPLY (see CONVERSATION). It is a conversation, not a new comment. Write a reply for every kind except spam and critical.',
      'Respond to their actual point in one or two short, natural sentences, like a person continuing a chat: agree when they are right, add at most one new fact from FACTS that supports their point. Never repeat our earlier reply, never write "Same ... data", never write "Thanks for watching". If they only say ok or thanks with no point, reply "".',
    ] : []),
  ].join('\n');
  const user = [
    `VIDEO: ${title}`,
    facts && u ? `FACTS:\n${factSheet(facts, u, hide, video?.opening).join('\n')}` : 'FACTS: none (write reply "")',
    // Only the opening lines: later lines reveal the answer, which the model must not see.
    ...(video?.lines?.length ? [`VIDEO SAID (first on-screen lines):\n${video.lines.slice(0, 2).join('\n')}`] : []),
    ...(thread ? [`CONVERSATION:\n${thread.theirs ? `Viewer first wrote: ${thread.theirs.slice(0, 400)}\n` : ''}We replied: ${thread.ours.slice(0, 400)}`] : []),
    `COMMENT: ${text.slice(0, 600)}`,
    ...(plainText(text) !== text.trim() ? [`COMMENT WITH SLANG WRITTEN OUT: ${plainText(text).slice(0, 600)}`] : []),
  ].join('\n\n');
  return { system, user };
}
