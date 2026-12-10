import { AUDIO_SPEAKER } from '../../shared/audioUpload'
import { micVoice } from '../../shared/micVoice'
import type { Segment } from '../store'
import { transcriptText } from '../notes/enhance'

/**
 * A meeting's transcript cut into pieces of about 300 words, for search across meetings: big enough to hold a point
 * with what led to it, small enough that the top dozen fit in one answer. Cuts fall where the speaker changes, so a
 * chunk reads like the transcript the notes model knows ("Name: …" lines).
 */
export const CHUNK_WORDS = 300
/** how chunks are cut: a new value cuts every meeting again (and so embeds it again) */
export const CHUNKS_VERSION = 2

export type Chunk = { startMs: number; endMs: number; text: string; speakers: string[] }

const who = (s: Segment) => (s.speaker === AUDIO_SPEAKER ? 'Audio' : s.track === 'me' ? micVoice(s) ?? 'You' : s.speaker || 'Them')
/** scripts written without spaces between words: each of their characters is half a word (about what one says) */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu
/** a line's length in words, so a Japanese or Cantonese chunk is about as long as an English one, not a whole line per word */
export const count = (s: string) => {
  const unspaced = s.match(UNSPACED)?.length ?? 0
  return s.replace(UNSPACED, ' ').split(/\s+/).filter(Boolean).length + unspaced / 2
}

/** segments: the meeting's visible lines, in order (hidden echo lines are left out by the store) */
export function chunkTranscript(segments: Segment[]): Chunk[] {
  // turns, and a turn too long for one chunk as runs of its lines
  const units: Segment[][] = []
  for (const s of segments) {
    const last = units.at(-1)
    const words = last ? last.reduce((n, x) => n + count(x.text), 0) : 0
    if (last && who(last[0]) === who(s) && words + count(s.text) <= CHUNK_WORDS) last.push(s); else units.push([s])
  }
  const chunks: Segment[][] = []
  let size = 0
  for (const u of units) {
    const n = u.reduce((k, x) => k + count(x.text), 0)
    const last = chunks.at(-1)
    if (last && size + n <= CHUNK_WORDS) { last.push(...u); size += n } else { chunks.push([...u]); size = n }
  }
  return chunks.map((c) => ({
    startMs: c[0].startMs, endMs: Math.max(...c.map((s) => s.endMs)), text: transcriptText(c), speakers: [...new Set(c.filter(s => s.speaker !== AUDIO_SPEAKER).map(who))],
  }))
}
