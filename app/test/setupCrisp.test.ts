import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { validateCatalog, type Catalog, type Hardware } from '@yogurt/picker'
import bundled from '../../catalog/catalog.json'
import licenses from '../../catalog/licenses.json'
import { SetupController, type CrispDeps, type SetupDeps } from '../src/main/setup'
import { fakeDownloadDeps } from '../src/main/fake'
import type { DownloadDeps } from '../src/main/downloader'

const catalog = bundled as unknown as Catalog
const mac: Hardware = { os: 'darwin', arch: 'arm64', cpuModel: 'Apple M1 Max', totalRamGB: 32, freeDiskGB: 500, gpu: { kind: 'unified', name: 'Apple M1 Max', vramGB: 24 } }
const file = (url: string) => decodeURIComponent(new URL(url).pathname.split('/').pop()!)
const NANO = file(catalog.crisp!.nano!.url), QWEN = file(catalog.crisp!.qwen!.url)

function setup(crisp: CrispDeps | undefined, over: Partial<SetupDeps> = {}) {
  const asked: string[] = []
  const inner = fakeDownloadDeps({ stepMs: 0 })
  const download: DownloadDeps['download'] = async (url, dir, name, onProgress, signal) => { asked.push(file(url)); return inner.download(url, dir, name, onProgress, signal) }
  const root = over.modelsDir ?? mkdtempSync(join(tmpdir(), 'yogurt-setup-crisp-'))
  const c = new SetupController({ getHardware: async () => mac, getCatalog: async () => catalog, modelsDir: root, download: { ...inner, download } as DownloadDeps, sha256Override: 'FAKE', retryDelaysMs: [0, 0],
    parakeet: { off: () => null, wantsWhisper: () => false, quietPollMs: 1 }, ...(crisp ? { crisp } : {}), ...over })
  return { c, root, asked }
}

describe('the catalog', () => {
  it('has Nano and Qwen3-ASR q8_0, pinned to revisions with checksums and sizes, Apache-2.0', () => {
    expect(catalog.crisp!.nano!.url).toBe('https://huggingface.co/cstr/cohere-transcribe-2.0-nano-GGUF/resolve/e6ea048e799a67d0d41085ccb48d72f34a6aaecb/cohere-transcribe-2-nano-q8_0.gguf')
    expect(catalog.crisp!.nano!.bytes).toBe(504498240)
    expect(catalog.crisp!.qwen!.sha256).toBe('f547589d5ca582e093b2d3312ad9ff13b609b43d413f972c0e92b823dde70a00')
    expect(catalog.crispServer!.tag).toBe('v0.8.58')
    expect(validateCatalog(bundled, licenses).ok).toBe(true)
    expect(validateCatalog({ ...bundled, crisp: { nano: { ...bundled.crisp.nano, license: 'CC-BY-NC-4.0' } } }, licenses).ok).toBe(false)
  })
})

describe('Nano and Qwen3-ASR on a Mac', () => {
  it('Nano is fetched after ready, tried, and used from then on; Qwen3-ASR waits until Cantonese is picked', async () => {
    let cantonese = false
    const tried: string[] = []
    const { c, asked } = setup({ off: () => null, wants: (e) => e === 'nano' || cantonese, measure: async (e) => { tried.push(e); return 0.05 } })
    await c.start()
    expect(c.state.phase).toBe('ready')
    await c.idle()
    expect(asked).toContain(NANO)
    expect(asked).not.toContain(QWEN)
    expect(tried).toEqual(['nano'])
    expect(c.installed()!.nano).toContain(NANO)
    expect(c.installed()!.qwen).toBeUndefined()
    cantonese = true
    c.wantCrisp()
    await c.idle()
    expect(tried).toEqual(['nano', 'qwen'])
    expect(c.installed()!.qwen).toContain(QWEN)
  })
  it('one that is here and passed its try is used from the start; one that failed its try is not', async () => {
    const first = setup({ off: () => null, wants: () => true, measure: async (e) => (e === 'nano' ? 0.05 : null) })
    await first.c.start(); await first.c.idle()
    expect(first.c.installed()!.nano).toContain(NANO)
    expect(first.c.installed()!.qwen).toBeUndefined()
    const measured: string[] = []
    const again = setup({ off: () => null, wants: () => false, measure: async (e) => { measured.push(e); return 0.05 } }, { modelsDir: first.root })
    await again.c.start()
    expect(again.c.installed()!.nano).toContain(NANO)
    await again.c.idle()
    expect(measured).toEqual([])
  })
  it('an install from before them (Parakeet and whisper in) gets Nano after its next start, without setting up again', async () => {
    const before = setup(undefined)
    await before.c.start(); await before.c.idle()
    expect(before.c.installed()!.parakeet).toBeTruthy()
    const now = setup({ off: () => null, wants: (e) => e === 'nano', measure: async () => 0.05 }, { modelsDir: before.root })
    await now.c.start()
    expect(now.c.state.phase).toBe('ready')
    expect(now.c.installed()!.nano).toBeUndefined()
    await now.c.idle()
    expect(now.asked).toEqual([NANO])
    expect(now.c.installed()!.nano).toContain(NANO)
    expect(now.c.installed()!.parakeet).toBe(before.c.installed()!.parakeet)
  })
  it('switched off, or not on this computer: nothing is fetched', async () => {
    const off = setup({ off: () => 'YOGURT_CRISP=off', wants: () => true })
    await off.c.start(); await off.c.idle()
    expect(off.asked).not.toContain(NANO)
    const pc = setup(undefined)
    await pc.c.start(); await pc.c.idle()
    expect(pc.asked).not.toContain(NANO)
    expect(pc.c.installed()!.nano).toBeUndefined()
  })
})
