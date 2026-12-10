import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { CRISP_NOTHING_LOGPROB, crispCode, crispCovers, crispKillSwitch, crispSegments, crispSignal, type CrispAnswer } from '../src/main/asr/crisp'
import { toHongKong } from '../src/main/asr/hk'
import { engineFor } from '../src/main/asr/parakeet'
import { createCrispReader, createTranscriber, PARAKEET_LOCK_MS } from '../src/main/asr/transcribe'
import type { Chunk } from '../src/main/asr/chunker'

const servers: Server[] = []
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r())))) })

/** a stand-in server: remembers each request's form fields and audio length, answers what `reply` says */
async function stub(reply: (n: number, fields: Record<string, string>) => unknown) {
  const seen: Array<{ fields: Record<string, string>; samples: number }> = []
  const server = createServer((req, res) => {
    const parts: Buffer[] = []
    req.on('data', (d: Buffer) => parts.push(d))
    req.on('end', () => {
      const body = Buffer.concat(parts)
      const fields: Record<string, string> = {}
      for (const m of body.toString('latin1').matchAll(/name="([^"]+)"(?!; filename)\r\n\r\n([^\r]*)\r\n/g)) fields[m[1]] = m[2]
      const riff = body.indexOf('RIFF')
      seen.push({ fields, samples: body.readUInt32LE(riff + 40) / 2 })
      res.setHeader('content-type', 'application/json')
      const answer = reply(seen.length - 1, fields) as { __status?: number }
      if (answer?.__status) res.statusCode = answer.__status
      res.end(JSON.stringify(answer))
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { url: async () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen }
}

/** CrispASR's answer: one segment over the chunk, every token as sure as `confidence` */
const crispSays = (text: string, confidence = 0.98, t0 = 200, t1 = 9000): CrispAnswer => ({
  text, segments: text ? [{ t0, t1, text, tokens: [...text.replace(/\s+/g, '')].map((ch) => ({ text: ch, confidence })) }] : [],
})
const whisperSays = (text: string, language = 'english', prob = 0.99) => ({ language, detected_language: language, detected_language_probability: prob, segments: text ? [{ start: 0.2, end: 2, text: ` ${text}`, avg_logprob: -0.1, no_speech_prob: 0.01 }] : [] })
const parakeetSays = (text: string) => {
  const tokens = text.split(' ').filter(Boolean).map((w, i) => ({ text: `▁${w}`, start: i * 0.3, end: i * 0.3 + 0.25, logprob: -0.01 }))
  return { duration: tokens.length * 0.3, text, tokens }
}
const chunk = (track: 'me' | 'them', startMs: number, sec = 10, clearMs = sec * 800): Chunk => ({ track, startMs, samples: new Float32Array(16000 * sec), clearMs })

describe('the languages Nano and Qwen3-ASR read', () => {
  it('Nano: English and Japanese; Qwen3-ASR: Cantonese, by code, locale or whisper\'s name', () => {
    expect(crispCode('nano', 'en')).toBe('en')
    expect(crispCode('nano', 'ja-JP')).toBe('ja')
    expect(crispCode('nano', 'japanese')).toBe('ja')
    expect(crispCode('nano', 'yue')).toBeNull()
    expect(crispCode('qwen', 'cantonese')).toBe('yue')
    expect(crispCode('qwen', 'zh')).toBeNull()
    expect(crispCovers('qwen', undefined)).toBe(false)
  })
  it('go to the first model here that knows the language, then Parakeet, then whisper', () => {
    const all = { parakeet: true, nano: true, qwen: true }
    expect(engineFor({ ...all, language: 'en' })).toEqual({ engine: 'nano', why: 'Transcribe Nano knows en' })
    expect(engineFor({ ...all, language: 'japanese' }).engine).toBe('nano')
    expect(engineFor({ ...all, language: 'yue' }).engine).toBe('qwen')
    expect(engineFor({ ...all, language: 'de' }).engine).toBe('parakeet')
    expect(engineFor({ ...all, language: 'ko' })).toEqual({ engine: 'whisper', why: 'Transcribe Nano and Qwen3-ASR and Parakeet do not know ko' })
    // not downloaded yet: as before they existed
    expect(engineFor({ parakeet: true, language: 'en' }).engine).toBe('parakeet')
    expect(engineFor({ parakeet: true, language: 'ja' })).toEqual({ engine: 'whisper', why: 'Parakeet does not know ja' })
    // given up on a track: the next one that knows the language, else whisper
    expect(engineFor({ ...all, language: 'en', skip: new Set(['nano'] as const) }).engine).toBe('parakeet')
    expect(engineFor({ ...all, language: 'ja', skip: new Set(['nano'] as const) })).toEqual({ engine: 'whisper', why: 'Transcribe Nano could not read this track' })
    expect(engineFor({ ...all, language: undefined }).engine).toBe('whisper')
  })
  it('are switched off with YOGURT_CRISP=off or "crisp": "off"', () => {
    expect(crispKillSwitch({})).toBeNull()
    expect(crispKillSwitch({ YOGURT_CRISP: 'OFF' })).toBe('YOGURT_CRISP=off')
    expect(crispKillSwitch({}, { crisp: 'off' })).toBe('"crisp": "off" in settings.json')
    expect(crispKillSwitch({}, { crisp: 'on' })).toBeNull()
  })
})

describe("CrispASR's answer", () => {
  it('becomes a line a sentence, sharing the segment\'s time by length', () => {
    const two = crispSegments({ segments: [{ t0: 1000, t1: 3000, text: 'Hello there. Fine!' }] })
    expect(two.map((x) => x.text)).toEqual([' Hello there.', ' Fine!'])
    expect(two[0].start).toBe(1)
    expect(two[0].end).toBeCloseTo(1 + 2 * 12 / 17)
    expect(two[1].start).toBe(two[0].end)
    expect(two[1].end).toBeCloseTo(3)
    expect(crispSegments({ segments: [{ t0: 0, t1: 2000, text: '你好。我哋開會啦' }] }).map((s) => s.text)).toEqual([' 你好。', ' 我哋開會啦'])
    expect(crispSegments({ segments: [{ t0: 0, t1: 1000, text: '  ' }] })).toEqual([])
  })
  it('says how sure it is: the mean log of its tokens\' confidence, control tokens left out', () => {
    const s = crispSignal({ segments: [{ tokens: [{ text: 'a', confidence: 1 }, { text: '<|en|>', confidence: 0.01 }, { text: ' ', confidence: 0.01 }, { text: 'b', confidence: Math.exp(-1) }] }] })
    expect(s.tokens).toBe(2)
    expect(s.meanLogprob).toBeCloseTo(-0.5)
    expect(crispSignal({}).meanLogprob).toBeNull()
  })
})

describe("CrispASR's reader", () => {
  it('sends the language and asks for json, and gives lines on meeting time', async () => {
    const srv = await stub(() => crispSays('Thanks for joining. Let us start.', 0.98, 500, 3500))
    const r = await createCrispReader(srv, 'nano')(chunk('them', 60_000, 4), undefined, 'english')
    expect(srv.seen[0].fields).toMatchObject({ language: 'en', response_format: 'json' })
    expect(r.lines.map((l) => [l.startMs, l.text])).toEqual([[60_500, 'Thanks for joining.'], [expect.any(Number), 'Let us start.']])
    expect(r.lines.at(-1)!.endMs).toBe(63_500)
    expect(r.flagged).toBe(false)
  })
  it('writes Cantonese in Hong Kong Traditional characters', async () => {
    const srv = await stub(() => crispSays('我哋下个礼拜一会分享评估结果。'))
    const r = await createCrispReader(srv, 'qwen')(chunk('them', 0), undefined, 'yue')
    expect(srv.seen[0].fields.language).toBe('yue')
    expect(r.text).toBe('我哋下個禮拜一會分享評估結果。')
    expect(r.said).toBe('我哋下個禮拜一會分享評估結果。')
  })
  it('a reading this unsure is nothing (Qwen3-ASR\'s "The." over silence); a less unsure long one is flagged for whisper', async () => {
    const silent = await stub(() => crispSays('The.', Math.exp(-1.35)))
    const r = await createCrispReader(silent, 'qwen')(chunk('them', 0, 5, 0), undefined, 'yue')
    expect(r.lines).toEqual([])
    expect(r.meanLogprob!).toBeLessThan(CRISP_NOTHING_LOGPROB)
    const unsure = await stub(() => crispSays('some words here', Math.exp(-0.8)))
    expect((await createCrispReader(unsure, 'nano')(chunk('them', 0), undefined, 'en')).flagged).toBe(true)
  })
  it('never sends more than 15 s in one pass, and puts the passes back on one clock', async () => {
    const srv = await stub((n) => crispSays(n ? 'two.' : 'one.', 0.98, 1000, 1500))
    const r = await createCrispReader(srv, 'nano')(chunk('them', 0, 28), undefined, 'en')
    expect(srv.seen).toHaveLength(2)
    for (const s of srv.seen) expect(s.samples / 16000).toBeLessThanOrEqual(15)
    expect(r.lines.map((l) => l.text)).toEqual(['one.', 'two.'])
    expect(r.lines[1].startMs).toBe(Math.round(srv.seen[0].samples / 16 + 1000))
  })
})

describe('a meeting with Nano and Qwen3-ASR', () => {
  it('English: Nano reads it, Parakeet and whisper are never asked', async () => {
    const w = await stub(() => whisperSays('whisper heard this'))
    const pk = await stub(() => parakeetSays('Parakeet heard this'))
    const nano = await stub(() => crispSays('Thanks for joining everyone.'))
    const engines: string[] = []
    const tr = createTranscriber({ url: w.url, language: () => 'en', parakeet: { url: pk.url, nano: { url: nano.url }, onEngine: (t, e, why) => engines.push(`${t} ${e}: ${why}`) } })
    expect((await tr(chunk('me', 0))).map((l) => l.text)).toEqual(['Thanks for joining everyone.'])
    expect(w.seen).toHaveLength(0)
    expect(pk.seen).toHaveLength(0)
    expect(engines).toEqual(['me nano: Transcribe Nano knows en'])
  })
  it('Cantonese picked: Qwen3-ASR reads it in Hong Kong characters; whisper, when it has to read, is told Chinese', async () => {
    const w = await stub(() => whisperSays('你好', 'chinese'))
    const pk = await stub(() => parakeetSays('x'))
    const qwen = await stub(() => crispSays('我哋开会啦。'))
    const tr = createTranscriber({ url: w.url, language: () => 'yue', parakeet: { url: pk.url, qwen: { url: qwen.url } } })
    expect((await tr(chunk('them', 0))).map((l) => l.text)).toEqual(['我哋開會啦。'])
    expect(qwen.seen[0].fields.language).toBe('yue')
    // without Qwen3-ASR: whisper reads Cantonese as Chinese
    const plain = createTranscriber({ url: w.url, language: () => 'yue' })
    await plain(chunk('them', 0))
    expect(w.seen.at(-1)!.fields.language).toBe('zh')
  })
  it("Cantonese whisper reads (before Qwen3-ASR is in, or for a chunk it was unsure of) is in Hong Kong characters too", async () => {
    const w = await stub(() => whisperSays('我们开会啦', 'chinese'))
    const tr = createTranscriber({ url: w.url, language: () => 'yue' })
    const lines = await tr(chunk('them', 0))
    expect(lines.map((l) => l.text)).toEqual(['我們開會啦'])
  })
  it('Qwen3-ASR keeps a Cantonese track when whisper, told Chinese, hears Chinese in the chunks it was unsure of', async () => {
    const w = await stub(() => whisperSays('我哋开会啦', 'chinese'))
    const pk = await stub(() => parakeetSays('x'))
    let unsure = true
    const qwen = await stub(() => crispSays('我哋开会啦，今日讲下个计划同埋时间表。', unsure ? Math.exp(-0.7) : 0.98))
    const engines: string[] = []
    const tr = createTranscriber({ url: w.url, language: () => 'yue', parakeet: { url: pk.url, qwen: { url: qwen.url }, onEngine: (t, e) => engines.push(`${t} ${e}`) } })
    for (let i = 0; i < 6; i++) await tr(chunk('them', i * 12_000))
    unsure = false
    expect((await tr(chunk('them', 80_000))).map((l) => l.text).join('')).toBe('我哋開會啦，今日講下個計劃同埋時間表。')
    expect(engines).toEqual(['them qwen'])
  })
  it("a short sound Nano read about as surely as real short lines go is kept; Parakeet's cut-off would have sent it to whisper", async () => {
    const w = await stub(() => whisperSays('whisper read it'))
    const nano = await stub(() => crispSays('Yeah, sure.', Math.exp(-0.7), 0, 1000))
    const tr = createTranscriber({ url: w.url, language: () => 'en', parakeet: { url: (await stub(() => parakeetSays('x'))).url, nano: { url: nano.url } } })
    expect((await tr(chunk('them', 0, 1.2, 900))).map((l) => l.text)).toEqual(['Yeah, sure.'])
    expect(w.seen).toHaveLength(0)
  })
  it('Nano failing twice gives the track to Parakeet for English; whisper reads the chunks it failed', async () => {
    const w = await stub(() => whisperSays('whisper read this'))
    // at a talking pace, so Parakeet's reading is not taken for a language it doesn't know
    const pk = await stub(() => parakeetSays('Parakeet read this and then it kept on reading every word that was said in the meeting for a good while longer'))
    const nano = await stub(() => ({ __status: 500, error: 'boom' }))
    const failed: string[] = []
    const tr = createTranscriber({ url: w.url, language: () => 'en', parakeet: { url: pk.url, nano: { url: nano.url }, onFailed: (f) => failed.push(`${f.track} ${f.engine} ${f.never}`) } })
    expect((await tr(chunk('me', 0))).map((l) => l.text)).toEqual(['whisper read this'])
    expect((await tr(chunk('me', 12_000))).map((l) => l.text)).toEqual(['whisper read this'])
    expect(failed).toEqual(['me nano true'])
    expect((await tr(chunk('me', 24_000))).map((l) => l.text).join(' ')).toMatch(/^Parakeet read this/)
  })
  it('Multi-language: once whisper has heard Japanese long enough, Nano reads the track', async () => {
    const lid = await stub(() => whisperSays('こんにちは皆さん今日はよろしくお願いします', 'japanese'))
    const w = await stub(() => whisperSays('big whisper', 'japanese'))
    const pk = await stub(() => parakeetSays('x'))
    const nano = await stub(() => crispSays('皆さん、今日はよろしくお願いします。'))
    const engines: string[] = []
    const tr = createTranscriber({ url: w.url, parakeet: { url: pk.url, lid: { url: lid.url }, nano: { url: nano.url }, onEngine: (t, e) => engines.push(`${t} ${e}`) } })
    let at = 0
    while (!engines.length && at < PARAKEET_LOCK_MS * 3) { await tr(chunk('them', at)); at += 10_000 }
    expect(engines).toEqual(['them nano'])
    const lines = await tr(chunk('them', at))
    expect(lines.map((l) => l.text)).toEqual(['皆さん、今日はよろしくお願いします。'])
    expect(nano.seen.at(-1)!.fields.language).toBe('ja')
    expect(pk.seen).toHaveLength(0)
  })
})
