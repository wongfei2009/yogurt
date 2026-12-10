import type { Segment } from '../store'
import type { Track } from '../capture'
import type { Chunk } from './chunker'
import { languageName } from './appleSpeech'
import { tokens } from './echo'
import { joinSaid, unspaced } from '../../shared/said'
import { isPromptEcho, isSilenceGuess, isSubtitleCredit, withoutPromptLabel } from './hallucination'
import { isPhantom, lineLevel } from './phantom'
import { engineFor, engineName, fastCovers, FAST_ENGINES, garbageSignal, garbageWatch, GARBAGE_MIN_CLEAR_MS, judgeable, parakeetPasses, parakeetSegments, shortAndUnsure, type Engine, type FastEngine, type ParakeetToken } from './parakeet'
import { toHongKong } from './hk'
import { CRISP_BLIP_LOGPROB, CRISP_NOTHING_LOGPROB, CRISP_UNSURE_LOGPROB, crispCode, crispSegments, crispSignal, type CrispAnswer, type CrispEngine } from './crisp'
import { whisperTold } from '../../shared/spoken'

/** What a chunk turns into: lines on meeting time. The meeting and the speaker are added where they are saved. */
export type Line = Omit<Segment, 'id' | 'meetingId' | 'speaker'> & {
  /** whisper's words with their times (live view only, never saved) */
  words?: Array<{ text: string; startMs: number; endMs: number }>
}
/** partial: a quick greedy reading of a chunk still being spoken (shown, never saved); the default is the careful beam search */
export type Transcribe = (c: Chunk, o?: { partial?: boolean }) => Promise<Line[]>

/** 16 kHz mono 16-bit wav, built in memory */
export function wavBytes(samples: Float32Array): Buffer {
  const n = samples.length * 2
  const b = Buffer.alloc(44 + n)
  b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(36 + n, 4); b.write('WAVE', 8, 'ascii')
  b.write('fmt ', 12, 'ascii'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22)
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34)
  b.write('data', 36, 'ascii'); b.writeUInt32LE(n, 40)
  for (let i = 0; i < samples.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * (samples[i] < 0 ? 32768 : 32767)), 44 + i * 2)
  return b
}

/** Empty, or the same few words over and over: whisper lost its way, usually because the language was wrong */
export function isGarbled(text: string): boolean {
  if (!text.trim()) return true
  const ts = tokens(text)
  return ts.length >= 8 && new Set(ts).size / ts.length <= 0.25
}

/** Noise tags and silence guesses whisper writes when nothing was said */
const NOISE = /^[[(♪*].*[\])♪*]$|^[♪\s.]+$/

type Heard = { start: number; end: number; text: string; avg_logprob?: number; no_speech_prob?: number; words?: Array<{ word: string; start: number; end: number }> }
type Verbose = { detected_language?: string; language?: string; detected_language_probability?: number; segments?: Heard[] }

/** how a segment starts when it carries on the one before: a letter or digit, or what closes a word or a clause */
const WORD_ON = /^[\p{L}\p{N}\p{M}]/u, WORD_END = /[\p{L}\p{N}\p{M}'’-]$/u
const CLOSES = /^[,.!?;:%'’\-…、。，．！？：；％]/u

/**
 * whisper ends a segment where a timestamp falls, which can be inside a word (" die In" + "sel verlassen") or before
 * a comma. Only a leading space starts a new word, so a segment without one belongs to the line before it.
 * Japanese and Chinese have no spaces at all: there a segment is its own line, unless it starts with a comma or a full stop.
 */
export function wholeSegments(segments: Heard[]): Heard[] {
  const out: Heard[] = []
  for (const s of segments) {
    const prev = out[out.length - 1]
    const on = prev && !/\s$/.test(prev.text) && prev.text.trim() && (CLOSES.test(s.text)
      || (WORD_ON.test(s.text) && WORD_END.test(prev.text) && !unspaced([...s.text][0]) && !unspaced([...prev.text].at(-1))))
    if (!prev || !on) { out.push({ ...s }); continue }
    prev.text += s.text
    prev.end = s.end
    if (prev.words || s.words) prev.words = [...(prev.words ?? []), ...(s.words ?? [])]
    // dropped as silence only when both parts would be
    if (prev.avg_logprob !== undefined && s.avg_logprob !== undefined) prev.avg_logprob = Math.max(prev.avg_logprob, s.avg_logprob)
    if (prev.no_speech_prob !== undefined && s.no_speech_prob !== undefined) prev.no_speech_prob = Math.min(prev.no_speech_prob, s.no_speech_prob)
  }
  return out
}

/** One speech server: where it is, and what to do when a request to it fails or finishes */
export type Target = {
  /** where the server is; starts it if need be */
  url: () => Promise<string>
  /** a request failed: bring the server back (true) or give up (false). Asked on each failed call; the server decides how often it agrees. */
  recover?: (reason: 'gone' | 'timeout', used?: string) => Promise<boolean>
  /** how long one request may take before the server is taken to be hung (default: requestTimeoutMs), or how long for this many samples */
  timeoutMs?: number | ((samples: number) => number)
  /** a careful (not partial) request to the server at `used` finished, after ms: how fast it reads */
  onTimed?: (samples: number, ms: number, used?: string) => void
}

type Opts = Target & {
  signal?: AbortSignal
  fetchFn?: typeof fetch
  /** the language a chunk was heard in, and how much was said in it (the notes are written in the main one) */
  /** locked: the track already had a language lock when this chunk was heard (one odd chunk before the lock should change nothing) */
  onLanguage?: (track: Track, language: string, chars: number, locked: boolean) => void
  /** the meeting's names and companies (vocab.ts whisperPrompt), read for each chunk since people join during a call */
  prompt?: () => string
  /** the language to tell whisper on every chunk (English only), read each time so a change counts from the next one; none: detect */
  language?: () => string | undefined
  /**
   * Parakeet's server, for tracks in a language it covers (asr/parakeet.ts): English only goes straight to it; in
   * Multi-language whisper hears which language a track is in first. None: whisper reads everything, as before.
   */
  parakeet?: Target & {
    /** Transcribe Nano (English, Japanese) and Qwen3-ASR (Cantonese) through CrispASR's server, where they are in (asr/crisp.ts) */
    nano?: Target
    qwen?: Target
    /**
     * a small whisper that hears which language a track is in while the main one (url, above) is a bigger model kept
     * for the languages Parakeet doesn't cover; none: the main whisper hears the language too
     */
    lid?: Target
    /** a track got its reader, or changed it: which, and why (for the log; whisper that can't keep up live pauses here) */
    onEngine?: (track: Track, engine: Engine, why: string) => void
    /**
     * a language Parakeet doesn't cover was clearly heard (whisper's name for it), told once per language as soon as
     * it is: on the first such chunk, or when a track falls off Parakeet over it. A bigger whisper may be fetched.
     */
    onUncovered?: (language: string) => void
    /**
     * parakeet-server failed twice in a row on a track (it won't start, crashed, or answers with an error), so whisper
     * has the track for the rest of the meeting. never: it did not answer once in this meeting.
     */
    onFailed?: (f: { track: Track; error: unknown; never: boolean; /** which fast model (Parakeet when left out) */ engine?: FastEngine }) => void
    /** whisper has both tracks from now on: Parakeet can't keep up here and whisper can (asr/index.ts) */
    handedOff?: () => boolean
  }
}

/** a chunk takes well under its own length to transcribe: 4 times that (at least 30 s) means the server hung */
export const requestTimeoutMs = (samples: number): number => Math.max(30_000, Math.round((samples / 16) * 4))

const MIN_LOCK_PROB = 0.8
const MIN_CLEAR_MS = 300
const MIN_LOCK_TOKENS = 2
/** how sure whisper must be that a locked track is now in another language, and how many lines in a row, to follow it */
const SWITCH_PROB = 0.9
const SWITCH_LINES = 2
/** failures of parakeet-server in a row on a track before whisper takes the track for the rest of the meeting */
export const PARAKEET_FAILURES = 2
/**
 * With Parakeet, the lock decides who reads the rest of the track, and the small whisper that hears the language is
 * only reliable on about 10 s of speech (every clip right at 10 s, 95.5% at 5 s): a track is locked once that much of
 * it was clearly heard in one language.
 */
export const PARAKEET_LOCK_MS = 10_000

/**
 * One request to a speech server's /inference, the server brought back and the request tried again when it crashed or
 * hung: twice at most (a graphics card that hangs twice moves to the processor on the second, #76, and the chunk still gets read).
 */
async function post(t: Target, samples: Float32Array, fields: Record<string, string>, o: { signal?: AbortSignal; fetchFn?: typeof fetch; timed?: boolean; name?: string }): Promise<unknown> {
  const fetchFn = o.fetchFn ?? fetch
  let used: string | undefined
  const send = async () => {
    // stopped already: nothing is sent
    o.signal?.throwIfAborted()
    const form = new FormData()
    form.set('file', new Blob([new Uint8Array(wavBytes(samples))], { type: 'audio/wav' }), 'chunk.wav')
    for (const [k, v] of Object.entries(fields)) form.set(k, v)
    used = await t.url()
    const ms = typeof t.timeoutMs === 'function' ? t.timeoutMs(samples.length) : t.timeoutMs ?? requestTimeoutMs(samples.length)
    return fetchFn(`${used}/inference`, { method: 'POST', body: form, signal: o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms) })
  }
  let res: Response | undefined
  let t0 = 0
  for (let tries = 0; !res; tries++) {
    try { t0 = Date.now(); res = await send() } catch (err) {
      o.signal?.throwIfAborted()
      const reason = err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'gone'
      if (tries >= 2 || !(await t.recover?.(reason, used).catch(() => false))) throw err
    }
  }
  if (res.ok && o.timed) t.onTimed?.(samples.length, Date.now() - t0, used)
  // (the answer's body is let go, or it is still being received when the request's time runs out)
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`${o.name ?? 'whisper-server'} answered ${res.status}`) }
  return res.json()
}

/** a server's segments as lines on meeting time, less what was never said (noise tags, the prompt read back, stock lines over a faint sound) */
function linesOf(c: Chunk, segments: Heard[], prompt: string): Line[] {
  // under 300 ms of clearly loud audio: a faint sound, where whisper's stock lines are made up
  const faint = c.clearMs !== undefined && c.clearMs < MIN_CLEAR_MS
  const lines: Line[] = []
  for (const s of wholeSegments(segments)) {
    const said = s.text.replace(/\s+/g, ' ').trim()
    // names from the prompt read back as a speaker label ("Eric and Sam Lee: so..."): the speech after it stays
    const text = withoutPromptLabel(said, prompt)
    if (!text || NOISE.test(text)) continue
    if ((s.no_speech_prob ?? 0) > 0.6 && (s.avg_logprob ?? 0) < -1) continue
    // read back from the prompt, or a stock line over a faint sound: whisper had nothing to read
    // a subtitle credit is never said in a meeting, faint or not
    if (isPromptEcho(text, prompt) || isSubtitleCredit(text) || (faint && isSilenceGuess(text))) continue
    // the label's words (through the one carrying its colon) go with it
    const kept = text === said ? s.words : s.words?.slice((s.words.findIndex((w) => w.word.includes(':')) + 1) || 0)
    const words = kept?.map((w) => ({ text: w.word, startMs: Math.round(c.startMs + w.start * 1000), endMs: Math.round(c.startMs + w.end * 1000) }))
    lines.push({ track: c.track, startMs: Math.round(c.startMs + s.start * 1000), endMs: Math.round(c.startMs + s.end * 1000), text, ...(words?.length ? { words } : {}) })
  }
  return lines
}

export type ParakeetReading = { lines: Line[]; text: string; /** the server's own text: spaced right around numbers, which the tokens can lose ("at10") */ said: string; /** it reads like a language Parakeet doesn't know (asr/parakeet.ts garbageSignal) */ flagged: boolean; meanLogprob: number | null; tokensPerSecond: number }

/**
 * Sends a chunk to parakeet-server and makes lines of its tokens: the same shape whisper's lines have (times on meeting
 * time, words with their own). Parakeet takes no prompt and has one way of reading, so a partial is the same request.
 * Never more than 15 s in one pass.
 */
export function createParakeetReader(t: Target, o: { signal?: AbortSignal; fetchFn?: typeof fetch } = {}): (c: Chunk, opt?: { partial?: boolean }) => Promise<ParakeetReading> {
  return async (c, opt) => {
    const tokens: ParakeetToken[] = []
    const said: string[] = []
    for (const pass of parakeetPasses(c.samples)) {
      const body = (await post(t, pass.samples, {}, { ...o, timed: !opt?.partial, name: 'parakeet-server' })) as { tokens?: ParakeetToken[]; text?: string }
      said.push(String(body.text ?? ''))
      const at = pass.offset / 16000
      for (const k of body.tokens ?? []) tokens.push({ text: String(k.text ?? ''), start: at + Number(k.start), end: at + Number(k.end), logprob: Number(k.logprob) })
    }
    const lines = linesOf(c, parakeetSegments(tokens), '')
    // tokens a second of clear speech where that is known: a chunk is cut at pauses of 1 s, so a slow talker's shorter pauses are in it
    const spoken = (c.clearMs ?? 0) >= GARBAGE_MIN_CLEAR_MS ? c.clearMs! / 1000 : c.samples.length / 16000
    return { lines, text: joinSaid(lines.map((l) => l.text)), said: joinSaid(said), ...garbageSignal(tokens, spoken) }
  }
}

/**
 * Sends a chunk to CrispASR's server (Nano or Qwen3-ASR) in the language given, and makes lines of its answer: one
 * per sentence, the same shape Parakeet's have. Like Parakeet it takes no prompt and reads a partial the same way.
 * A reading this unsure is nothing (CRISP_NOTHING_LOGPROB); flagged: unsure enough that whisper should read the chunk.
 */
export function createCrispReader(t: Target, engine: CrispEngine, o: { signal?: AbortSignal; fetchFn?: typeof fetch } = {}): (c: Chunk, opt?: { partial?: boolean }, language?: string) => Promise<ParakeetReading> {
  return async (c, opt, language) => {
    // one it reads, or another code (the speed check reads its English clip with each); none: the model's first language
    const code = crispCode(engine, language) ?? (language && /^[a-z]{2,3}$/.test(language) ? language : engine === 'nano' ? 'en' : 'yue')
    // at most 15 s a pass, like Parakeet's, put back on one clock
    const body: CrispAnswer = { text: '', segments: [] }
    for (const pass of parakeetPasses(c.samples)) {
      const a = (await post(t, pass.samples, { language: code, response_format: 'json' }, { ...o, timed: !opt?.partial, name: 'crispasr' })) as CrispAnswer
      const at = pass.offset / 16
      body.text = joinSaid([body.text ?? '', String(a.text ?? '')])
      for (const x of a.segments ?? []) body.segments!.push({ ...x, t0: at + Number(x.t0 ?? 0), t1: at + Number(x.t1 ?? x.t0 ?? 0) })
    }
    const signal = crispSignal(body)
    const nothing = signal.meanLogprob !== null && signal.meanLogprob < CRISP_NOTHING_LOGPROB
    // Cantonese as Hong Kong writes it: Qwen3-ASR writes it in Simplified characters
    const hk = code === 'yue' ? toHongKong : (x: string) => x
    const segments = nothing ? [] : crispSegments(body).map((x) => ({ ...x, text: hk(x.text) }))
    const lines = linesOf(c, segments, '')
    const spoken = (c.clearMs ?? 0) >= GARBAGE_MIN_CLEAR_MS ? c.clearMs! / 1000 : c.samples.length / 16000
    const flagged = !nothing && signal.meanLogprob !== null && signal.meanLogprob < CRISP_UNSURE_LOGPROB
    return { lines, text: joinSaid(lines.map((l) => l.text)), said: nothing ? '' : hk(String(body.text ?? '').trim()), flagged, meanLogprob: signal.meanLogprob, tokensPerSecond: spoken > 0 ? signal.tokens / spoken : 0 }
  }
}

/**
 * Sends chunks to whisper-server's /inference. Auto-detecting the language on every short chunk flips on short sentences,
 * so once a track has been heard clearly in one language, later chunks on it are told that language.
 * An empty or garbled answer on a locked track asks again with the language open; the lock goes only if that hears something.
 * People switch languages too: whisper still guesses each chunk's language from the audio, so a line clearly in another
 * one is read again in it, and two such lines in a row move the lock (one, like a name or a quote, doesn't).
 *
 * With Parakeet (o.parakeet), the language decides who reads a track: Parakeet where it covers the language picked
 * (English only) or the one the track is locked on, whisper otherwise. A chunk Parakeet reads like a language it
 * doesn't know (5 s or more, flagged) is read by whisper instead; when whisper hears a language Parakeet doesn't cover
 * in a few of those in a row, the track goes back to whisper: for good when the language was picked, to be heard
 * again when it was detected. A short sound on the other side that Parakeet is unsure of goes to whisper too, which
 * writes nothing where it hears no speech (a notification, a screenshot).
 */
export function createTranscriber(o: Opts): Transcribe {
  const locked: Partial<Record<Track, string>> = {}
  /** lines in a row a locked track was clearly heard in another language */
  const strays: Partial<Record<Track, number>> = {}
  const pk = o.parakeet
  /** the fast models here, each with its reader (asr/parakeet.ts, asr/crisp.ts) */
  const readers: Partial<Record<FastEngine, (c: Chunk, opt?: { partial?: boolean }, language?: string) => Promise<ParakeetReading>>> = {}
  if (pk) {
    readers.parakeet = createParakeetReader(pk, { signal: o.signal, fetchFn: o.fetchFn })
    if (pk.nano) readers.nano = createCrispReader(pk.nano, 'nano', { signal: o.signal, fetchFn: o.fetchFn })
    if (pk.qwen) readers.qwen = createCrispReader(pk.qwen, 'qwen', { signal: o.signal, fetchFn: o.fetchFn })
  }
  /** a fast model here knows this language (whether or not it still reads the track) */
  const covered = (language: string | null | undefined): boolean => FAST_ENGINES.some((e) => !!readers[e] && fastCovers(e, language))
  /** whisper that hears a track's language (and reads it meanwhile): the small one where there is one */
  const hears: Target = pk?.lid ?? o
  const watch = garbageWatch<Track>()
  /** per track, the fast models that gave it up (they failed, or could not read its language): the next one, or whisper, reads it */
  const off: Partial<Record<Track, Set<FastEngine>>> = {}
  const giveUp = (track: Track, e: FastEngine) => { (off[track] ??= new Set()).add(e) }
  /** with Parakeet: how much of an unlocked track was clearly heard in one language so far */
  const evidence: Partial<Record<Track, { language: string; ms: number }>> = {}
  const reader: Partial<Record<Track, Engine>> = {}
  /** each fast model's failures in a row per track, and whether it ever answered in this meeting */
  const failures = new Map<string, number>()
  const answered = new Set<FastEngine>()
  const toldUncovered = new Set<string>()
  const uncovered = (language: string) => {
    if (!pk || toldUncovered.has(language)) return
    toldUncovered.add(language)
    try { pk.onUncovered?.(language) } catch (e) { console.error('noting a language Parakeet does not cover failed', e) }
  }
  /** who would read a track in this language now, without saying so */
  const pick = (track: Track, language: string | undefined): Engine =>
    engineFor({ parakeet: !!pk, nano: !!readers.nano, qwen: !!readers.qwen, language, fellBack: !!pk?.handedOff?.(), skip: off[track] }).engine
  const route = (track: Track, language: string | undefined): Engine => {
    const r = engineFor({ parakeet: !!pk, nano: !!readers.nano, qwen: !!readers.qwen, language, fellBack: !!pk?.handedOff?.(), skip: off[track] })
    // not known yet: whisper only hears the language, nobody has the track
    if (pk && language && reader[track] !== r.engine) { reader[track] = r.engine; try { pk.onEngine?.(track, r.engine, r.why) } catch (e) { console.error('telling who reads a track failed', e) } }
    return r.engine
  }

  const call = async (c: Chunk, language: string, partial = false, guess = !partial, target: Target = o): Promise<{ lines: Line[]; text: string; language: string; prob: number }> => {
    const prompt = o.prompt?.() ?? ''
    // Cantonese goes to whisper as Chinese: only large-v3 knows it (shared/spoken.ts whisperTold)
    const fields: Record<string, string> = { response_format: 'verbose_json', language: whisperTold(language), temperature: '0.0', no_timestamps: 'false' }
    // a partial is read once, greedily: a few times faster than the server's beam search, good enough for a first look
    if (partial) { fields.beam_size = '1'; fields.best_of = '1' }
    // a language guess nobody reads costs a second pass of the encoder, about a third of the request
    if (!guess) fields.no_language_probabilities = 'true'
    if (prompt) fields.prompt = prompt
    const body = (await post(target, c.samples, fields, { signal: o.signal, fetchFn: o.fetchFn, timed: !partial })) as Verbose
    let lines = linesOf(c, body.segments ?? [], prompt)
    // Cantonese, which whisper writes as Chinese: in Hong Kong's characters, like Qwen3-ASR's lines
    if (language === 'yue') lines = lines.map((l) => ({ ...l, text: toHongKong(l.text), ...(l.words ? { words: l.words.map((w) => ({ ...w, text: toHongKong(w.text) })) } : {}) }))
    return { lines, text: joinSaid(lines.map((l) => l.text)), language: body.detected_language ?? body.language ?? 'auto', prob: body.detected_language_probability ?? 0 }
  }

  /**
   * A fast model's reading, or 'failed' when its server would not give one (it won't start, crashed, answered with an
   * error): whisper then reads the chunk, so no audio goes unread over it. Two failures in a row and that model gives
   * the track up for the rest of the meeting (the next one that knows the language, or whisper, reads it).
   */
  const tryFast = async (e: FastEngine, c: Chunk, opt: { partial?: boolean } | undefined, language: string | undefined): Promise<ParakeetReading | 'failed'> => {
    const key = `${c.track} ${e}`
    try {
      const p = await readers[e]!(c, opt, language)
      failures.set(key, 0)
      answered.add(e)
      return p
    } catch (error) {
      // stopped by the person: nothing failed
      o.signal?.throwIfAborted()
      const n = (failures.get(key) ?? 0) + 1
      failures.set(key, n)
      const last = n >= PARAKEET_FAILURES
      const server = e === 'parakeet' ? 'parakeet-server' : `crispasr (${engineName(e)})`
      console.warn(`ASR ${c.track}: ${server} failed (${error instanceof Error ? error.message : String(error)}): whisper reads this chunk${last ? `, and ${engineName(e)} gives the track up for the rest of this meeting` : ''}`)
      if (last && !off[c.track]?.has(e)) {
        giveUp(c.track, e)
        try { pk!.onFailed?.({ track: c.track, error, never: !answered.has(e), engine: e }) } catch (err) { console.error('telling that Parakeet failed did not work', err) }
      }
      return 'failed'
    }
  }
  /**
   * A short sound on the other side that a fast model read unsurely (asr/parakeet.ts shortAndUnsure): whisper reads it
   * instead, and a system sound comes back empty. Not the mic: in a room Parakeet is unsure of real short lines too,
   * and whisper's detector misses some of them. Too short to say anything about the track's language.
   */
  const withoutBlip = async (e: FastEngine, c: Chunk, p: ParakeetReading, language: string): Promise<ParakeetReading> => {
    if (c.track !== 'them' || !p.text.trim() || !shortAndUnsure(c, p.meanLogprob, e === 'parakeet' ? undefined : CRISP_BLIP_LOGPROB)) return p
    try {
      const r = await call(c, language, false, false)
      // whisper's own made-up lines on a short sound: a stock line where Parakeet heard other words (asr/phantom.ts)
      const levels = c.levels, heard = r.lines.length
      if (levels) r.lines = r.lines.filter((l) => !isPhantom({ text: l.text, level: lineLevel(levels, c.startMs, l.startMs, l.endMs), language, otherReading: p.text }))
      r.text = joinSaid(r.lines.map((l) => l.text))
      console.info(`ASR ${c.track}: Parakeet is unsure of a short sound (mean log-probability ${p.meanLogprob!.toFixed(2)}, ${Math.round(c.samples.length / 16)} ms): whisper ${r.text.trim() ? 'reads it' : heard ? 'writes only a made-up line, so it gets no line' : 'hears no speech in it, so it gets no line'}`)
      return { ...p, lines: r.lines, text: r.text }
    } catch (error) {
      o.signal?.throwIfAborted()
      // whisper is not there to ask: Parakeet's reading stays
      console.warn(`ASR ${c.track}: whisper could not check a short sound (${error instanceof Error ? error.message : String(error)})`)
      return p
    }
  }
  /**
   * A fast model's reading of a finished chunk, null when whisper should read it instead (it reads like a language
   * the model doesn't know, and the chunk is long enough to say so: 5 s, with someone clearly talking), or 'failed'.
   * language: the one picked, or the one the track is locked on.
   */
  const viaFast = async (e: FastEngine, c: Chunk, language: string): Promise<ParakeetReading | null | 'failed'> => {
    const p = await tryFast(e, c, undefined, language)
    if (p === 'failed') return p
    if (!judgeable(c)) return withoutBlip(e, c, p, language)
    if (!p.flagged) { watch.saw(c.track, false); return p }
    console.warn(`ASR ${c.track}: ${engineName(e)}'s reading looks like a language it doesn't know (mean log-probability ${p.meanLogprob === null ? 'none' : p.meanLogprob.toFixed(2)}, ${p.tokensPerSecond.toFixed(1)} tokens a second): whisper reads this chunk`)
    return null
  }
  /**
   * whisper read a chunk a fast model could not: did it hear a language that model doesn't know? Only then does the
   * chunk count against the model (in a noisy room it is unsure of a language it knows now and then). true: a few in a
   * row, the model gives the track up.
   */
  const givesUp = (e: FastEngine, c: Chunk, heard: string, prob: number): boolean => {
    // whisper only guessing (hold music, noise) says nothing about the language
    // Cantonese goes to whisper as Chinese (whisperTold), so Chinese is what it hears there
    if (heard === 'auto' || fastCovers(e, heard) || (e === 'qwen' && (heard === 'chinese' || heard === 'zh')) || prob < MIN_LOCK_PROB) return false
    const gaveUp = watch.saw(c.track, true)
    if (gaveUp) {
      console.warn(`ASR ${c.track}: whisper hears ${heard} where ${engineName(e)} could not read, several chunks in a row: ${engineName(e)} leaves this track`)
      giveUp(c.track, e)
      if (!covered(heard)) uncovered(heard)
    }
    return gaveUp
  }

  const read: Transcribe = async (c, opt) => {
    const forced = o.language?.()
    if (forced) {
      const e = route(c.track, forced)
      if (e !== 'whisper') {
        const p = opt?.partial ? await tryFast(e, c, opt, forced) : await viaFast(e, c, forced)
        if (p && p !== 'failed') {
          if (!opt?.partial && p.text.trim()) o.onLanguage?.(c.track, languageName(forced), p.text.length, true)
          return p.lines
        }
        if (p === null) {
          // whisper reads it in the language picked, and says which language it hears in the audio
          const r = await call(c, forced, false, true)
          if (givesUp(e, c, r.language, r.prob)) route(c.track, forced)
          if (r.text.trim() && !isGarbled(r.text)) o.onLanguage?.(c.track, languageName(forced), r.text.length, true)
          return r.lines
        }
        // the fast model's server failed: whisper reads this chunk like any other in the language picked
        route(c.track, forced)
      }
      // the person said which language it is: nothing to detect, lock or look at again
      const r = await call(c, forced, !!opt?.partial, false)
      if (!opt?.partial && r.text.trim() && !isGarbled(r.text)) o.onLanguage?.(c.track, languageName(forced), r.text.length, true)
      return r.lines
    }
    const had = locked[c.track]
    /** a fast model has this track but not this chunk: whisper reads it with the language open, and the lock stays */
    let aside = false
    /** the fast model that set this chunk aside */
    let asideBy: FastEngine | undefined
    const e = had ? route(c.track, had) : 'whisper'
    if (had && e !== 'whisper') {
      const p = opt?.partial ? await tryFast(e, c, opt, had) : await viaFast(e, c, had)
      if (p && p !== 'failed') {
        if (!opt?.partial && p.text.trim()) o.onLanguage?.(c.track, had, p.text.length, true)
        return p.lines
      }
      // unsure of the language: whisper hears it again. The server failed: whisper reads it in the locked language
      if (p === null) { aside = true; asideBy = e }
      else route(c.track, had)
    }
    // a partial neither locks the language nor counts towards it: the finished line does
    if (opt?.partial) return (await call(c, had ?? 'auto', true, false, had ? o : hears)).lines
    let r = await call(c, aside || !had ? 'auto' : had, false, true, aside || !had ? hears : o)
    if (pk && (aside || !had) && r.language !== 'auto' && r.text.trim()) {
      if (covered(r.language) && !aside && r.prob >= MIN_LOCK_PROB) {
        // whisper clearly heard a language a fast model covers: its reading of the chunk is the better one, unless it
        // looks unsure itself (the track is not locked yet, so even a short chunk's doubt counts here)
        const f = pick(c.track, r.language)
        const p = f === 'whisper' ? 'failed' : await tryFast(f, c, undefined, r.language)
        if (p !== 'failed' && p.text.trim() && !p.flagged) r = { ...r, lines: p.lines, text: p.text }
      } else if (!covered(r.language) && !isGarbled(r.text) && r.prob >= MIN_LOCK_PROB) uncovered(r.language)
      if (!covered(r.language) && pk.lid && !isGarbled(r.text)) {
        // the small whisper only heard which language it is: the bigger one reads it
        const again = await call(c, r.language)
        if (again.text.trim() && !isGarbled(again.text)) r = { ...again, language: r.language, prob: Math.max(again.prob, r.prob) }
      }
    }
    if (aside) {
      if (!givesUp(asideBy!, c, r.language, r.prob)) {
        if (r.language !== 'auto' && r.text.trim() && !isGarbled(r.text)) o.onLanguage?.(c.track, r.language, r.text.length, true)
        return r.lines
      }
      // a few in a row in a language the model doesn't know: the track is heard again from scratch, like one never
      // locked, starting with this chunk
      delete locked[c.track]; delete evidence[c.track]; delete reader[c.track]
    }
    /** the lock this chunk was read under (none once the fast model gave the track up) */
    const was = aside ? undefined : had
    if (was && isGarbled(r.text)) {
      const open = await call(c, 'auto')
      // nothing in any language (VAD found no speech, or only made-up lines): the lock stays
      if (open.text.trim()) { delete locked[c.track]; r = open }
    }
    // told the locked language, yet clearly in another: read again in that one, and after a few such lines follow it
    if (was && locked[c.track] === was && r.language !== 'auto' && r.language !== was && r.prob >= SWITCH_PROB && tokens(r.text).length >= MIN_LOCK_TOKENS) {
      const heard = r.language
      const again = await call(c, heard)
      if (again.text.trim() && !isGarbled(again.text)) {
        r = { ...again, language: heard, prob: Math.max(again.prob, r.prob) }
        strays[c.track] = (strays[c.track] ?? 0) + 1
        if (strays[c.track]! >= SWITCH_LINES) { locked[c.track] = heard; strays[c.track] = 0; lockedOn(c.track, heard) }
      }
    } else if (r.language === was) strays[c.track] = 0
    if (r.language !== 'auto' && r.text.trim() && !isGarbled(r.text)) o.onLanguage?.(c.track, r.language, r.text.length, !!was)
    if (!locked[c.track] && r.language !== 'auto' && r.prob >= MIN_LOCK_PROB && !isGarbled(r.text) && tokens(r.text).length >= MIN_LOCK_TOKENS) {
      const ev = evidence[c.track]?.language === r.language ? evidence[c.track]! : { language: r.language, ms: 0 }
      ev.ms += c.samples.length / 16
      evidence[c.track] = ev
      // without Parakeet the first clear chunk locks, as it always did
      if (!pk || ev.ms >= PARAKEET_LOCK_MS) { locked[c.track] = r.language; delete evidence[c.track]; lockedOn(c.track, r.language) }
    }
    return r.lines
  }

  /**
   * A short line on the other side with no speech under it was made up by the model (asr/phantom.ts): it goes, so nobody
   * is given words they never said. Not the mic: in a room the person's own quiet lines are real.
   */
  return async (c, opt) => {
    const lines = await read(c, opt)
    const levels = c.levels
    if (c.track !== 'them' || !levels) return lines
    const language = o.language?.() ?? locked[c.track] ?? evidence[c.track]?.language
    const kept = lines.filter((l) => !isPhantom({ text: l.text, level: lineLevel(levels, c.startMs, l.startMs, l.endMs), language }))
    if (!opt?.partial && kept.length < lines.length) console.info(`ASR ${c.track}: ${lines.length - kept.length} short line(s) with no speech under them dropped`)
    return kept
  }

  /** a track is locked on a language: with Parakeet, that says who reads it from here on */
  function lockedOn(track: Track, language: string) {
    if (!pk) return
    watch.reset(track)
    if (route(track, language) === 'whisper' && !covered(language)) uncovered(language)
  }
}
