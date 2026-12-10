import type { Engine } from '../engine'
import { docText, queryText, toVector } from './vectors'

/** a chunk is about 300 words; anything longer is cut at 6,000 characters, or less where each character is a token */
const MAX_CHARS = 6000
/** characters the search model reads as about a token each (Chinese, Japanese, Korean, Thai and the like); others are under 0.4 */
const DENSE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u
/** tokens kept for the text, with room left of the 4,096 the engine gives the model */
const MAX_TOKENS = 3600

/** the text cut where it would no longer fit the model, by an estimate of its tokens */
export function clip(text: string): string {
  let tokens = 0, i = 0
  for (const ch of text) {
    tokens += DENSE.test(ch) ? 1 : 0.4
    if (tokens > MAX_TOKENS || i + ch.length > MAX_CHARS) break
    i += ch.length
  }
  return text.slice(0, i)
}

/**
 * The embedding model as the library needs it: through the notes model's worker (one thing at a time there), once it
 * is downloaded. model() names what made a vector (the model and the dims kept), so a new model means new vectors.
 */
export function createEmbedder(o: { engine: Pick<Engine, 'embed' | 'unloadEmbed'>; modelPath: () => string | undefined; id: string; dims: number }) {
  let used = false
  const run = async (texts: string[]) => {
    const path = o.modelPath()
    if (!path) return undefined
    used = true
    return (await o.engine.embed(path, texts.map(clip))).map((v) => toVector(v, o.dims))
  }
  return {
    ready: () => !!o.modelPath(),
    model: () => `${o.id}@${o.dims}`,
    /** a question's vector; undefined before the model is in */
    query: async (q: string) => (await run([queryText(q)]))?.[0],
    /** pieces of meetings, each with its meeting's title */
    docs: (items: Array<{ title: string; text: string }>) => run(items.map((i) => docText(i.title, i.text))),
    /** let go with the notes model when the queue is idle (or a small Mac records) */
    async unload() { if (used) { used = false; await o.engine.unloadEmbed().catch((e) => console.error('letting the embedding model go failed', e)) } },
  }
}
export type Embedder = ReturnType<typeof createEmbedder>
