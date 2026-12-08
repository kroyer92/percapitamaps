// All settings come from app/.env (see the launch checklist, step 3.1).
const env = process.env;

function list(v: string | undefined): string[] {
  return (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

export const FORMAT_CODES = ['MAP_REVEAL', 'COUNTDOWN', 'THEN_NOW', 'SCALE', 'GUESS'] as const;
export type Format = (typeof FORMAT_CODES)[number];

// Countdown retired 28 Nov 2026: it held viewers worst of all formats (stayed ~31%, median 137
// engaged views over 28 days against Map Reveal's ~48% and 459), so its turns go to the others.
export const RETIRED_FORMATS: Format[] = (env.COUNTDOWN_ON ?? 'off').toLowerCase() === 'on' ? [] : ['COUNTDOWN'];

function activeFormats(names: string[]): Format[] {
  const known = names.filter((f): f is Format => (FORMAT_CODES as readonly string[]).includes(f));
  const active = known.filter((f) => !RETIRED_FORMATS.includes(f));
  return active.length ? active : ['MAP_REVEAL'];
}

export const config = {
  port: Number(env.PORT ?? 8080),
  telegramToken: env.TELEGRAM_BOT_TOKEN ?? '',
  telegramChatId: env.TELEGRAM_CHAT_ID ?? '',
  pg: {
    host: env.POSTGRES_HOST ?? 'postgres',
    database: env.POSTGRES_DB ?? 'percapita',
    user: env.POSTGRES_USER ?? 'percapita',
    password: env.POSTGRES_PASSWORD ?? '',
    port: Number(env.POSTGRES_PORT ?? 5432),
  },
  mediaDomain: env.MEDIA_DOMAIN ?? '',
  mediaDir: env.MEDIA_DIR ?? '/opt/percapita/public',
  rendersDir: env.RENDERS_DIR ?? '/opt/percapita/renders',
  musicDir: env.MUSIC_DIR ?? '/opt/percapita/app/music',
  modelsDir: env.MODELS_DIR ?? '/models',
  python: env.PYTHON_BIN ?? '/opt/py/bin/python',
  bundleDir: env.REMOTION_BUNDLE ?? '/app/bundle',
  ollamaUrl: (env.OLLAMA_URL ?? 'http://ollama:11434').replace(/\/$/, ''),
  ollamaFallbackUrl: (env.OLLAMA_FALLBACK_URL ?? 'http://ollama:11434').replace(/\/$/, ''),
  ollamaModel: env.OLLAMA_MODEL ?? 'qwen3:8b',
  ollamaNumCtx: Number(env.OLLAMA_NUM_CTX ?? 6144),
  ollamaEmbedModel: env.OLLAMA_EMBED_MODEL ?? 'nomic-embed-text',
  // Hosted models, tried in LLM_PROVIDERS order (default: every one with a key, then the VPS model).
  llmProviders: (env.LLM_PROVIDERS ?? 'gemini,groq,ollama').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  // Comment drafts: only Gemini and Groq (the processors named in privacy.md).
  commentProviders: (env.COMMENT_LLM_PROVIDERS ?? 'gemini,groq').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  geminiKey: env.GEMINI_API_KEY ?? '',
  // A comma list: when one model is busy (Google answers 503 at peak times), the next one is asked.
  geminiModels: list(env.GEMINI_MODEL || 'gemini-3.8-flash,gemini-3.6-flash,gemini-3.5-flash-lite'),
  groqKey: env.GROQ_API_KEY ?? '',
  groqModel: env.GROQ_MODEL || 'openai/gpt-oss-120b',
  renderConcurrency: Math.max(1, Number(env.RENDER_CONCURRENCY ?? 1)),
  renderThreads: Math.max(1, Number(env.RENDER_THREADS ?? 3)),
  channelName: env.CHANNEL_NAME ?? 'Per Capita Maps',
  channelHandle: env.CHANNEL_HANDLE ?? '@PerCapitaMaps',
  voiceA: env.VOICE_A || 'am_michael',
  voiceB: env.VOICE_B || 'af_heart',
  voice: env.VOICE ?? '',
  voiceRotation: env.VOICE_ROTATION ?? '',
  // A format listed twice gets double weight. A retired format (RETIRED_FORMATS) is left out even
  // when FORMATS in .env still lists it; COUNTDOWN_ON=on brings Countdown back.
  formats: activeFormats(list(env.FORMATS || FORMAT_CODES.join(','))),
  // The weekly "what is winning" scan (scan.ts): a plain YouTube Data API key from its own free
  // Google Cloud project (public search only). /ytkey in Telegram stores one without a restart.
  ytResearchKey: env.YT_RESEARCH_KEY ?? '',
  lengthTest: list(env.LENGTH_TEST),
  hookTest: list(env.HOOK_TEST),
  seriesNaming: (env.SERIES_NAMING ?? 'off').toLowerCase() === 'on',
  playlists: {
    MAP_REVEAL: env.PLAYLIST_MAP_REVEAL ?? '',
    COUNTDOWN: env.PLAYLIST_COUNTDOWN ?? '',
    THEN_NOW: env.PLAYLIST_THEN_NOW ?? '',
    SCALE: env.PLAYLIST_SCALE ?? '',
    GUESS: env.PLAYLIST_GUESS ?? '',
  } as Record<Format, string>,
  playlistLongform: env.PLAYLIST_LONGFORM ?? '',
  // Publishing slots in US Eastern time; the bot also shows them in LOCAL_TZ.
  publishSlots: list(env.PUBLISH_SLOTS || '13:00,19:00'),
  slotTz: env.SLOT_TZ || 'America/New_York',
  localTz: env.LOCAL_TZ || 'Europe/Copenhagen',
  youtubeApiUploads: (env.YOUTUBE_API_UPLOADS ?? 'off').toLowerCase() === 'on',
  n8nApprovedWebhook: env.N8N_APPROVED_WEBHOOK || 'http://n8n:5678/webhook/percapita-approved',
  instagramToken: env.INSTAGRAM_ACCESS_TOKEN ?? '',
  instagramUserId: env.INSTAGRAM_USER_ID ?? '',
  instagramApiVersion: env.INSTAGRAM_API_VERSION || 'v23.0',
  instagramDelayHours: Number(env.INSTAGRAM_DELAY_HOURS ?? 24),
  whisperModel: env.WHISPER_MODEL || 'small.en',
  // The "most people would guess X" beat right after the Map Reveal hook. Off since 29 Oct 2026:
  // every scored video lost the most viewers there (0:04–0:07). GUESS_BEAT=on brings it back.
  // Countdown keeps its guess: it comes later and drives the pinned "you" row under the ladder.
  guessBeat: (env.GUESS_BEAT ?? 'off').toLowerCase() === 'on',
  // The Map Reveal opening test (from 2 Nov 2026, see opening.ts): "alternate" gives every other
  // Map Reveal the rank strip opening; "classic" or "rank_strip" gives every Map Reveal that one.
  mrOpening: (['classic', 'rank_strip'].find((v) => v === (env.MR_OPENING ?? '').toLowerCase()) ?? 'alternate') as 'alternate' | 'classic' | 'rank_strip',
  // Weekly analytics JSON for Claude's review; keep off until the YouTube API audit is approved.
  analysisExport: (env.ANALYSIS_EXPORT ?? 'off').toLowerCase() === 'on',
  analysisExportToken: env.ANALYSIS_EXPORT_TOKEN ?? '',
  // Per Capita Nation (src/nation): a daily census Short of the viewers who joined on the passport
  // page. NATION_START is Day 1 (YYYY-MM-DD in SLOT_TZ); empty means no episodes yet, while the
  // page already takes citizens. The census runs NATION_LEAD_HOURS before NATION_SLOT (US Eastern).
  nation: {
    start: env.NATION_START ?? '',
    slot: env.NATION_SLOT || '16:00',
    leadHours: Number(env.NATION_LEAD_HOURS ?? 2),
    // The preview approves itself this many minutes before the slot unless you reject it (0 = wait for you).
    autoApproveMinutes: Number(env.NATION_AUTO_APPROVE_MINUTES ?? 60),
    domain: env.NATION_DOMAIN ?? '',
    playlist: env.PLAYLIST_NATION ?? '',
    igDelayHours: Number(env.NATION_IG_DELAY_HOURS ?? 0),
    joinsPerDay: Number(env.NATION_JOINS_PER_DAY ?? 3), // per address, against spam
    // Votes wait for villagers: they open at NATION_VOTE_FROM citizens, and a question is only
    // decided once it has NATION_VOTE_MIN votes; until then it stays open from day to day.
    voteFrom: Number(env.NATION_VOTE_FROM ?? 50),
    voteMin: Number(env.NATION_VOTE_MIN ?? 20),
  },
};

// Per Capita Nation episodes are jobs rows too (topic_id NULL), so uploads, Instagram, analytics
// and scorecards work as for every Short. They are not one of the rotating FORMATS.
export const NATION = 'NATION';
export const isNation = (format: string | null | undefined) => format === NATION;

export const FORMAT_NAMES: Record<Format, string> = {
  MAP_REVEAL: 'Map Reveal',
  COUNTDOWN: 'Top 10 Countdown',
  THEN_NOW: 'Then vs Now',
  SCALE: 'If the World Were 100 People',
  GUESS: 'Guess the Country',
};
