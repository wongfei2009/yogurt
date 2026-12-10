/**
 * Two more speech models beside Parakeet, run by CrispASR's server (crispasr --server, built by scripts/native.sh; a Mac
 * only for now): Cohere Transcribe 2 Nano for English and Japanese, and Qwen3-ASR 0.6B for Cantonese. Each reads only
 * the languages it is listed for here; whisper still hears which language a track is in, and reads every other one.
 * This file is the plain logic: which languages, how the server's answer turns into lines, and when a reading is unsure.
 */

/** the two models CrispASR runs for Yogurt */
export type CrispEngine = 'nano' | 'qwen'
export const CRISP_ENGINES: readonly CrispEngine[] = ['nano', 'qwen']

/** each one's languages: their codes and whisper's names for them (its guesses name languages in full) */
export const CRISP_LANGUAGES: Readonly<Record<CrispEngine, Readonly<Record<string, string>>>> = {
  // Nano knows 14; English and Japanese are the ones it is used for (on English it beat Parakeet, on Japanese whisper)
  nano: { en: 'english', ja: 'japanese' },
  // Qwen3-ASR is the only model here that knows Cantonese
  qwen: { yue: 'cantonese' },
}

/** The code a model is told for a language: a code ("ja"), a locale ("ja-JP") or whisper's name ("japanese"). */
export function crispCode(engine: CrispEngine, language: string | null | undefined): string | null {
  if (!language) return null
  const l = language.trim().toLowerCase()
  const table = CRISP_LANGUAGES[engine]
  const byName = Object.keys(table).find((code) => table[code] === l)
  if (byName) return byName
  const code = l.split(/[-_]/)[0]
  return Object.hasOwn(table, code) ? code : null
}
export const crispCovers = (engine: CrispEngine, language: string | null | undefined): boolean => crispCode(engine, language) !== null

/** what the server says for one request (POST /inference, response_format json): segments in ms, each token's confidence */
export type CrispAnswer = {
  text?: string
  segments?: Array<{ t0?: number; t1?: number; text?: string; tokens?: Array<{ text?: string; confidence?: number }> }>
}

/** a line as whisper-server's verbose_json has it (seconds), so everything after reads all engines the same way */
export type CrispSegment = { start: number; end: number; text: string }

/**
 * Under this mean log-confidence a reading is nothing at all: Qwen3-ASR wrote "The." over 5 s of near silence at
 * -1.35, while every real line tried (call audio, 1.5 s pieces, Japanese and Cantonese) stayed above -0.75.
 */
export const CRISP_NOTHING_LOGPROB = -1.0
/**
 * Under this on a long chunk (asr/parakeet.ts judgeable), the model is likely reading a language it doesn't know, or
 * noise: whisper reads that chunk. Real speech of 7 s or more stayed above -0.39 on both models.
 */
export const CRISP_UNSURE_LOGPROB = -0.6

/**
 * A short sound (asr/parakeet.ts BLIP_MAX_MS) read less surely than this goes to whisper, like Parakeet's under
 * BLIP_LOGPROB: lower than Parakeet's, as these models' short real lines went down to -0.75.
 */
export const CRISP_BLIP_LOGPROB = -0.9

/** the answer's tokens: their mean log-confidence, and how many there are (control pieces and empty ones left out) */
export function crispSignal(a: CrispAnswer): { meanLogprob: number | null; tokens: number } {
  const confidences: number[] = []
  for (const s of a.segments ?? []) for (const t of s.tokens ?? []) {
    const text = String(t.text ?? '').replace(/▁/g, '').trim()
    if (!text || /^<.*>$/.test(text) || typeof t.confidence !== 'number') continue
    confidences.push(Math.max(1e-6, Math.min(1, t.confidence)))
  }
  return { meanLogprob: confidences.length ? confidences.reduce((n, c) => n + Math.log(c), 0) / confidences.length : null, tokens: confidences.length }
}

const SENTENCE_END = /[.?!…。？！]["'”’」』)\]]*\s*/gu

/**
 * The server's segments as sentences, each with its share of the segment's time by length: a 15 s chunk comes back as
 * one segment, where a line a sentence keeps echo checks and speakers as fine as Parakeet's. No word times come back,
 * so the share is a guess; the live view spreads words over a line the same way.
 */
export function crispSegments(a: CrispAnswer): CrispSegment[] {
  const out: CrispSegment[] = []
  for (const s of a.segments ?? []) {
    const text = String(s.text ?? '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    const start = Number(s.t0 ?? 0) / 1000, end = Math.max(start, Number(s.t1 ?? s.t0 ?? 0) / 1000)
    const parts: string[] = []
    let at = 0
    for (const m of text.matchAll(SENTENCE_END)) {
      const stop = m.index + m[0].length
      parts.push(text.slice(at, stop).trim())
      at = stop
    }
    if (at < text.length) parts.push(text.slice(at).trim())
    const kept = parts.filter(Boolean)
    const total = kept.reduce((n, p) => n + [...p].length, 0) || 1
    let t = start
    for (const p of kept) {
      const next = t + ((end - start) * [...p].length) / total
      // a leading space, like whisper's segments: lines in languages with spaces join with one
      out.push({ start: t, end: next, text: ` ${p}` })
      t = next
    }
  }
  return out
}

/** YOGURT_CRISP=off, or "crisp": "off" in settings.json: Nano and Qwen3-ASR are never used, Parakeet and whisper read as before */
export function crispKillSwitch(env: Record<string, string | undefined>, settings: { crisp?: unknown } = {}): string | null {
  if (env.YOGURT_CRISP?.trim().toLowerCase() === 'off') return 'YOGURT_CRISP=off'
  if (typeof settings.crisp === 'string' && settings.crisp.trim().toLowerCase() === 'off') return '"crisp": "off" in settings.json'
  return null
}
