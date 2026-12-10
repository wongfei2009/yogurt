import { describe, expect, it } from 'vitest'
import { clip, createEmbedder } from '../src/main/library/embedder'

describe('what the search model is given', () => {
  it('keeps English up to 6,000 characters, as before', () => {
    const t = 'We agreed to cut the budget. '.repeat(400)
    expect(clip(t)).toBe(t.slice(0, 6000))
    expect(clip('short')).toBe('short')
  })

  it('cuts Chinese, Japanese and Korean sooner, since each character is about a token', () => {
    for (const unit of ['支付功能過唔到保安審查，', '予算を削減します。', '예산을 줄이기로 했습니다. ']) {
      const t = clip(unit.repeat(1000))
      expect(t.length).toBeLessThan(4600)
      expect(t.length).toBeGreaterThan(3500)
    }
  })

  it('never splits a character made of two code units', () => {
    const t = clip('🎉'.repeat(5000))
    expect(t.length % 2).toBe(0)
    expect(t.length).toBeLessThanOrEqual(6000)
  })

  it('sends every text through the cut', async () => {
    const sent: string[][] = []
    const e = createEmbedder({ engine: { embed: async (_p, texts) => { sent.push(texts); return texts.map(() => [1, 0]) }, unloadEmbed: async () => {} }, modelPath: () => '/m.gguf', id: 'm', dims: 2 })
    await e.docs([{ title: '週會', text: '支付功能過唔到保安審查，'.repeat(1000) }])
    expect(sent[0][0].length).toBeLessThan(4600)
  })
})
