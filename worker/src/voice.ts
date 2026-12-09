import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { lastJsonLine, run } from './lib/proc.js';

const ORDINALS = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth', 'twentieth'];

const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const TENS_TH = ['', '', 'twentieth', 'thirtieth', 'fortieth', 'fiftieth', 'sixtieth', 'seventieth', 'eightieth', 'ninetieth'];

// "31st" -> "thirty-first", "142nd" -> "one hundred forty-second" (Per Capita Nation's ranks).
export function ordinalWords(n: number): string | undefined {
  if (!Number.isInteger(n) || n < 1 || n > 999) return undefined;
  const hundreds = Math.floor(n / 100), rest = n % 100;
  const head = hundreds ? `${ONES[hundreds]} hundred` : '';
  if (!rest) return `${head}th`;
  const tail = rest <= 20 ? ORDINALS[rest] : rest % 10 === 0 ? TENS_TH[rest / 10] : `${TENS[Math.floor(rest / 10)]}-${ORDINALS[rest % 10]}`;
  return head ? `${head} ${tail}` : tail;
}

// Spell out what the voice engine would otherwise misread.
export function speakable(text: string): string {
  return text
    // Big numbers are rounded for the ear only ("$131,338" -> "131 thousand dollars"); the screen and
    // the captions keep the exact value. Read in full, each one took about 3 seconds.
    .replace(/\b\d{1,3}(?:,\d{3})+\b(?!\.\d)/g, (m) => {
      const n = Number(m.replace(/,/g, ''));
      if (n >= 1e9) return `${+(n / 1e9).toFixed(1)} billion`;
      if (n >= 1e6) return `${+(n / 1e6).toFixed(1)} million`;
      if (n >= 1e4) return `${Math.round(n / 1e3)} thousand`;
      return m;
    })
    // "$2,760." -> "2,760 dollars." The number must not swallow the comma or full stop after it,
    // or the voice says "2,760. Dollars" and the next word gets glued on ("dollarsway").
    .replace(/\$(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(\s+(?:trillion|billion|million|thousand))?/g, (_m, n, dec, big) => `${n}${dec ?? ''}${big ?? ''} dollars`)
    .replace(/(\d)\s*%/g, '$1 percent')
    .replace(/(\d)\s*°C/g, '$1 degrees')
    .replace(/CO₂/g, 'C O 2')
    .replace(/(\d)\s*kWh\b/g, '$1 kilowatt hours')
    .replace(/(\d)\s*kg\b/g, '$1 kilograms')
    .replace(/(\d)\s*cm\b/g, '$1 centimetres')
    .replace(/(\d)\s*mm\b/g, '$1 millimetres')
    .replace(/(\d)\s*km\b/g, '$1 kilometres')
    .replace(/(\d(?:\.\d+)?)x\b/g, '$1 times')
    // "3.53" -> "3 point 5 3"; the voice drops the dot otherwise.
    .replace(/(\d)\.(\d+)/g, (_m, a, b) => `${a} point ${b.split('').join(' ')}`)
    .replace(/#(\d+)/g, 'number $1')
    // "6th" (the rank strip hook, "America? Only 6th richest.") -> "sixth".
    .replace(/\b(\d{1,3})(?:st|nd|rd|th)\b/gi, (m, n) => ordinalWords(Number(n)) || m)
    .replace(/\bvs\.?\b/gi, 'versus')
    .replace(/\s+/g, ' ')
    .trim();
}

// Words the voice says the wrong way. Only the audio gets these; captions keep the real spelling.
// "live" is nearly always the verb in our scripts ("where do they live"), not "live show".
function forVoice(text: string): string {
  return text.replace(/\blive\b/gi, (w) => (w[0] === 'L' ? 'Liv' : 'liv'));
}

export interface VoiceClip { id: string; path: string; seconds: number }

export async function synthesize(items: { id: string; text: string }[], voice: string, outdir: string): Promise<VoiceClip[]> {
  await fs.mkdir(outdir, { recursive: true });
  const job = {
    models_dir: path.join(config.modelsDir, 'kokoro'),
    voice,
    outdir,
    speed: Number(process.env.VOICE_SPEED ?? 1.05),
    items: items.map((i) => ({ id: i.id, text: forVoice(speakable(i.text)) })),
  };
  const { stdout } = await run(config.python, [path.resolve('py/tts.py')], { input: JSON.stringify(job), timeoutMs: 10 * 60_000 });
  return lastJsonLine<{ items: VoiceClip[] }>(stdout).items;
}

export interface Word { word: string; start: number; end: number }

export async function transcribe(audio: string, timeoutMs = 10 * 60_000): Promise<Word[]> {
  const job = { models_dir: config.modelsDir, model: config.whisperModel, audio };
  const { stdout } = await run(config.python, [path.resolve('py/transcribe.py')], { input: JSON.stringify(job), timeoutMs });
  return lastJsonLine<{ words: Word[] }>(stdout).words;
}

// British and American spellings of the same spoken word. The script writes "tonnes" and
// "kilometres"; Whisper often writes "tons" and "kilometers". Job #136 (8 Dec 2026) failed QA on
// five "tonnes"/"tons" pairs while the voice was fine.
const SAME_WORD: Record<string, string> = {
  tonnes: 'tons', tonne: 'ton', metres: 'meters', metre: 'meter', kilometres: 'kilometers', kilometre: 'kilometer',
  centimetres: 'centimeters', centimetre: 'centimeter', millimetres: 'millimeters', millimetre: 'millimeter',
  litres: 'liters', litre: 'liter', programme: 'program', programmes: 'programs', centre: 'center', centres: 'centers',
  defence: 'defense', labour: 'labor', grey: 'gray',
};

// Word error rate between what the script says and what Whisper heard, plus the mismatches
// ("said X, heard Y"), so a failed check shows what went wrong.
export function wordDiff(expected: string, heard: string): { wer: number; mistakes: string[] } {
  // Numbers are left out: Whisper writes them in many ways ("1.44", "1. 44", "one point four
  // four"), and the script's numbers are already checked against the data elsewhere.
  const NUMBER = /^(\d+|point|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion)$/;
  // "dollars" goes too: Whisper writes "$2,760 dollars" for "2,760 dollars", so it would count twice.
  const norm = (s: string) => speakable(s).toLowerCase().replace(/₂/g, '2')
    // The voice reads "CO₂" as "C O 2"; Whisper writes it "CO2", "C02" or "CO two". All the same word.
    .replace(/\bc[\s-]?[o0][\s-]?(?:2|two)\b/g, ' co2 ')
    .replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w && !NUMBER.test(w) && !/^dollars?$/.test(w))
    .map((w) => SAME_WORD[w] ?? w);
  const a = norm(expected);
  const b = norm(heard);
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  // Walk back through the table, grouping neighbouring edits into one "said / heard" pair.
  const mistakes: string[] = [];
  let said: string[] = [];
  let got: string[] = [];
  const flush = () => {
    if (said.length || got.length) mistakes.unshift(`said "${said.join(' ') || '—'}", heard "${got.join(' ') || '—'}"`);
    said = []; got = [];
  };
  let i = a.length, j = b.length;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1] && d[i][j] === d[i - 1][j - 1]) { flush(); i--; j--; }
    else if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + 1) { said.unshift(a[--i]); got.unshift(b[--j]); }
    else if (i > 0 && d[i][j] === d[i - 1][j] + 1) said.unshift(a[--i]);
    else got.unshift(b[--j]);
  }
  flush();
  return { wer: a.length ? d[a.length][b.length] / a.length : 0, mistakes };
}

export function wordErrorRate(expected: string, heard: string): number {
  return wordDiff(expected, heard).wer;
}
