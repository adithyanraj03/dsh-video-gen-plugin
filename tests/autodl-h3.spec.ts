import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AUTODL_DEFAULT_WORKFLOWS,
  autodlCreateVideo,
  autodlDownloadContent,
  autodlGetVideo,
  autodlListModels,
  isAutoDLBaseUrl,
  quoteAutoDLWorkflow,
  resetAutoDLStateForTest,
  validateAutoDLDownloadUrl,
} from '../src/autodl-h3.js'
import { resolveApiKey } from '../src/credentials.js'
import { resolveReferences } from '../src/reference-image.js'
import { createClient, type ReferenceImage } from '../src/video-api.js'

const PNG_HEADER = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10,
])

function makeRef(index: number, sizeBytes?: number): ReferenceImage {
  const data = sizeBytes === undefined ? PNG_HEADER : new Uint8Array(sizeBytes)
  if (sizeBytes !== undefined) data.set(PNG_HEADER, 0)
  return { data, mediaType: 'image/png', name: `ref-${String(index)}.png` }
}

function fakeFetch(handler: (url: string, init?: RequestInit) => Response): {
  calls: { url: string; init?: RequestInit }[]
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>
} {
  const calls: { url: string; init?: RequestInit }[] = []
  return {
    calls,
    fetchFn: async (url, init) => {
      calls.push(init === undefined ? { url } : { url, init })
      return handler(url, init)
    },
  }
}

beforeEach(() => {
  resetAutoDLStateForTest()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('isAutoDLBaseUrl', () => {
  it('matches autodl.art and subdomains only', () => {
    expect(isAutoDLBaseUrl('https://autodl.art')).toBe(true)
    expect(isAutoDLBaseUrl('https://www.autodl.art/')).toBe(true)
    expect(isAutoDLBaseUrl('https://api.autodl.art/v1')).toBe(true)
    expect(isAutoDLBaseUrl('https://notautodl.art')).toBe(false)
    expect(isAutoDLBaseUrl('https://evil.com/autodl.art')).toBe(false)
    expect(isAutoDLBaseUrl('not-a-url')).toBe(false)
  })
})

describe('AUTODL_DEFAULT_WORKFLOWS and quoteAutoDLWorkflow', () => {
  it('includes all 26 built-in MiniMax H3 workflows', () => {
    const ids = Object.keys(AUTODL_DEFAULT_WORKFLOWS)
    expect(ids).toHaveLength(26)
    for (const extra of [
      'minimax_h3_zm_u30',
      'minimax_h3_804',
      'minimax_h3_805',
      'minimax_h3_zm_nono',
      'minimax_h3_zm_u22',
      'minimax_h3_adl_int8',
      'minimax_h3_zm_titi',
      'minimax_h3_zm_titim',
    ]) {
      expect(AUTODL_DEFAULT_WORKFLOWS[extra]).toBeDefined()
    }
  })

  it('maps shorthand resolutions for 801/802/803/z0901..03 to provider enums', () => {
    expect(quoteAutoDLWorkflow('minimax_h3_801', 5, '1088p横').providerResolution).toBe('1088p横(1920*1088)')
    expect(quoteAutoDLWorkflow('minimax_h3_802', 5, '768p横').providerResolution).toBe('768p横(1376*768)')
    expect(quoteAutoDLWorkflow('minimax_h3_803', 5, '1440p竖').providerResolution).toBe('1440p竖(1440*2560)')
    expect(quoteAutoDLWorkflow('minimax_h3_z0901', 5, '768p横').providerResolution).toBe('768p横(1344*768)')
    expect(quoteAutoDLWorkflow('minimax_h3_z0902', 5, '768p横').providerResolution).toBe('768p横(1376*768)')
    expect(quoteAutoDLWorkflow('minimax_h3_z0903', 5, '1088p横').providerResolution).toBe('1088p横(1920*1088)')
  })

  it('defaults u30 to 480p横 and omits providerResolution for unset 804/805', () => {
    const u30 = quoteAutoDLWorkflow('minimax_h3_zm_u30', 5)
    expect(u30.resolution).toBe('480p横')
    expect(u30.providerResolution).toBe('480p横')
    expect(u30.known).toBe(true)

    const w804Unset = quoteAutoDLWorkflow('minimax_h3_804', 5)
    expect(w804Unset.providerResolution).toBeUndefined()
    expect(w804Unset.known).toBe(true)

    const w805Unset = quoteAutoDLWorkflow('minimax_h3_805', 5)
    expect(w805Unset.providerResolution).toBeUndefined()

    const w804Explicit = quoteAutoDLWorkflow('minimax_h3_804', 5, '1088p横')
    expect(w804Explicit.providerResolution).toBe('1088p横(1920*1088)')
  })

  it('computes peak vs offpeak Asia/Shanghai pricing and handles unknown workflows conservatively', () => {
    vi.useFakeTimers()
    // 03:00 Asia/Shanghai = 19:00 UTC previous day -> offpeak
    vi.setSystemTime(new Date('2026-11-25T19:00:00Z'))
    const offpeak = quoteAutoDLWorkflow('minimax_h3_lightx2v_no_pic', 5, '480p横')
    expect(offpeak.window).toBe('offpeak')
    expect(offpeak.estimatedCny).toBe(0.15)
    expect(offpeak.worstCny).toBe(0.2)

    // 14:00 Asia/Shanghai = 06:00 UTC -> peak
    vi.setSystemTime(new Date('2026-11-26T06:00:00Z'))
    const peak = quoteAutoDLWorkflow('minimax_h3_lightx2v_no_pic', 5, '480p横')
    expect(peak.window).toBe('peak')
    expect(peak.estimatedCny).toBe(0.2)
    expect(peak.worstCny).toBe(0.2)

    const unknown = quoteAutoDLWorkflow('minimax_h3_custom_future', 5)
    expect(unknown.known).toBe(false)
    expect(unknown.estimatedCny).toBeGreaterThan(0)
    expect(unknown.worstCny).toBeGreaterThanOrEqual(unknown.estimatedCny)
  })
})

describe('autodlListModels and autodlCreateVideo', () => {
  it('sends raw Authorization token without Bearer prefix on list', async () => {
    const fake = fakeFetch(() => new Response(JSON.stringify({
      code: 'Success',
      data: [{ workflow_id: 'minimax_h3_lightx2v_no_pic' }, { id: 'minimax_h3_801' }],
    }), { status: 200 }))
    const client = createClient({ baseURL: 'https://autodl.art', token: 'autodl-secret', fetchFn: fake.fetchFn })
    const models = await autodlListModels(client)
    expect(models).toEqual(['minimax_h3_lightx2v_no_pic', 'minimax_h3_801'])
    const call = fake.calls[0]!
    expect(call.url).toBe('https://autodl.art/api/v1/comfyui/comfyui_workflow/list')
    expect((call.init?.headers as Record<string, string>).authorization).toBe('autodl-secret')
  })

  it('clamps duration 1..15, handles 20k prompts, omits 804/805 resolution, and sets u30 default', async () => {
    const fake = fakeFetch(() => new Response(JSON.stringify({
      code: 'Success',
      data: { task_id: 'bf8c1056-1234-4abc-8def-0123456789ab', status: 'QUEUED' },
    }), { status: 200 }))
    const client = createClient({ baseURL: 'https://autodl.art', token: 'tok', fetchFn: fake.fetchFn })

    const longPrompt = 'a'.repeat(20000)
    const job804 = await autodlCreateVideo(client, {
      model: 'minimax_h3_804',
      prompt: longPrompt,
      seconds: 30,
      size: '1280x704',
    })
    expect(job804).toMatchObject({
      id: 'bf8c1056-1234-4abc-8def-0123456789ab',
      status: 'queued',
      progress: 5,
      stage: 'Queued on AutoDL H3',
      seconds: 15,
      fromPicture: false,
    })
    const body804 = JSON.parse(fake.calls[0]!.init?.body as string) as Record<string, unknown>
    expect(body804.duration).toBe(15)
    expect(body804.resolution).toBeUndefined()
    expect((fake.calls[0]!.init?.headers as Record<string, string>).authorization).toBe('tok')

    await autodlCreateVideo(client, {
      model: 'minimax_h3_805',
      prompt: 'scene',
      seconds: 0,
      resolutionOverride: '1088p横',
    })
    const body805 = JSON.parse(fake.calls[1]!.init?.body as string) as Record<string, unknown>
    expect(body805.duration).toBe(1)
    expect(body805.resolution).toBe('1088p横(1920*1088)')

    await autodlCreateVideo(client, { model: 'minimax_h3_zm_u30', prompt: 'scene', seconds: 5 })
    const bodyU30 = JSON.parse(fake.calls[2]!.init?.body as string) as Record<string, unknown>
    expect(bodyU30.resolution).toBe('480p横')
  })

  it('encodes 1..9 ref_image_N or first_frame/last_frame for first-last workflows', async () => {
    const fake = fakeFetch(() => new Response(JSON.stringify({
      code: 'Success',
      data: { task_id: '11111111-2222-3333-4444-555555555555' },
    }), { status: 200 }))
    const client = createClient({ baseURL: 'https://autodl.art', token: 'tok', fetchFn: fake.fetchFn })

    await autodlCreateVideo(
      client,
      { model: 'minimax_h3_b99_002', prompt: 'transition', seconds: 5 },
      { references: [makeRef(0), makeRef(1)] },
    )
    const firstLastBody = JSON.parse(fake.calls[0]!.init?.body as string) as Record<string, unknown>
    expect(typeof firstLastBody.first_frame).toBe('string')
    expect(String(firstLastBody.first_frame)).toMatch(/^data:image\/png;base64,/)
    expect(typeof firstLastBody.last_frame).toBe('string')
    expect(firstLastBody.ref_image_0).toBeUndefined()

    const nineRefs = Array.from({ length: 9 }, (_, i) => makeRef(i))
    const job9 = await autodlCreateVideo(
      client,
      { model: 'minimax_h3_801', prompt: 'multi', seconds: 5, resolutionOverride: '1088p横', mode: '高质模式' },
      { references: nineRefs },
    )
    expect(job9.fromPicture).toBe(true)
    const multiBody = JSON.parse(fake.calls[1]!.init?.body as string) as Record<string, unknown>
    expect(multiBody.resolution).toBe('1088p横(1920*1088)')
    expect(multiBody.mode).toBe('高质模式')
    for (let i = 0; i < 9; i += 1) {
      expect(String(multiBody[`ref_image_${String(i)}`])).toMatch(/^data:image\/png;base64,/)
    }

    await expect(autodlCreateVideo(
      client,
      { model: 'minimax_h3_801', prompt: 'too many', seconds: 5 },
      { references: Array.from({ length: 10 }, (_, i) => makeRef(i)) },
    )).rejects.toThrow(/at most 9/)
  })

  it('gracefully falls back when >1.5MB reference image cannot be downscaled', async () => {
    const fake = fakeFetch(() => new Response(JSON.stringify({
      code: 'Success',
      data: { task_id: '22222222-2222-3333-4444-555555555555' },
    }), { status: 200 }))
    const client = createClient({ baseURL: 'https://autodl.art', token: 'tok', fetchFn: fake.fetchFn })
    const large = makeRef(0, 1_700_000)
    const job = await autodlCreateVideo(
      client,
      { model: 'minimax_h3_lightx2v_v5', prompt: 'big img', seconds: 5 },
      { references: [large] },
    )
    expect(job.fromPicture).toBe(true)
    const body = JSON.parse(fake.calls[0]!.init?.body as string) as Record<string, unknown>
    expect(String(body.ref_image_0)).toMatch(/^data:image\/png;base64,/)
  })
})

describe('autodlGetVideo and autodlDownloadContent', () => {
  it('maps QUEUED/RUNNING/SUCCESS/FAILED and never leaks video URL in RemoteVideoJob', async () => {
    const signedUrl = 'https://cg-comfyui-prod.tos-cn-beijing.volces.com/clip.mp4?X-Tos-Signature=secret123'
    let step = 0
    const fake = fakeFetch((url) => {
      if (url.startsWith(signedUrl)) {
        return new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200, headers: { 'content-length': '5' } })
      }
      step += 1
      if (step === 1) return new Response(JSON.stringify({ code: 'Success', data: { status: 'QUEUED' } }), { status: 200 })
      if (step === 2) return new Response(JSON.stringify({ code: 'Success', data: { status: 'RUNNING', duration: 25 } }), { status: 200 })
      if (step === 3) {
        return new Response(JSON.stringify({
          code: 'Success',
          data: { status: 'SUCCESS', results: [{ type: 'video', url: signedUrl }] },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 'Success', data: { status: 'FAILED', err_msg: 'oom' } }), { status: 200 })
    })

    const client = createClient({ baseURL: 'https://autodl.art', token: 'tok', fetchFn: fake.fetchFn })
    const id = 'bf8c1056-1234-4abc-8def-0123456789ab'

    const q = await autodlGetVideo(client, id)
    expect(q).toMatchObject({ id, status: 'queued', progress: 10 })

    const r = await autodlGetVideo(client, id)
    expect(r.status).toBe('in_progress')
    expect(r.progress).toBeGreaterThanOrEqual(20)
    expect(r.progress).toBeLessThanOrEqual(88)
    expect(r.stage).toBe('Rendering video and sound on AutoDL H3')

    const s = await autodlGetVideo(client, id)
    expect(s).toMatchObject({ id, status: 'completed', progress: 100 })
    expect(JSON.stringify(s)).not.toContain('secret123')
    expect(JSON.stringify(s)).not.toContain('volces.com')

    await expect(autodlDownloadContent(client, id, { kind: 'thumbnail', maxBytes: 1024 })).rejects.toMatchObject({
      status: 404,
      code: 'no_thumbnail',
      retryable: false,
    })

    const bytes = await autodlDownloadContent(client, id, { maxBytes: 1024 })
    expect([...bytes]).toEqual([1, 2, 3, 4, 5])

    const f = await autodlGetVideo(client, 'other-id')
    expect(f.status).toBe('failed')
    expect(f.error?.message).toBe('oom')
  })

  it('validates download URLs against private networks and enforces maxBytes', () => {
    expect(validateAutoDLDownloadUrl('https://cg-comfyui-prod.tos-cn-beijing.volces.com/a.mp4?x=1')).toContain('volces.com')
    expect(() => validateAutoDLDownloadUrl('http://cg-comfyui-prod.tos-cn-beijing.volces.com/a.mp4')).toThrow()
    expect(() => validateAutoDLDownloadUrl('https://localhost/a.mp4')).toThrow()
    expect(() => validateAutoDLDownloadUrl('https://127.0.0.1/a.mp4')).toThrow()
    expect(() => validateAutoDLDownloadUrl('https://192.168.1.10/a.mp4')).toThrow()
    expect(() => validateAutoDLDownloadUrl('https://10.0.0.5/a.mp4')).toThrow()
  })
})

describe('resolveReferences', () => {
  it('resolves 1..9 workspace and absolute paths and rejects >9 or missing/invalid files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vgen-refs-'))
    try {
      const absImg = join(dir, 'abs.png')
      const relImg = join(dir, 'rel.png')
      const badTxt = join(dir, 'bad.txt')
      await writeFile(absImg, PNG_HEADER)
      await writeFile(relImg, PNG_HEADER)
      await writeFile(badTxt, 'not an image')

      const agent = { session: { deriveMessages: () => [], header: { cwd: dir } } }
      const attachments = { readImage: async () => { throw new Error('unused') } }

      const refs = await resolveReferences({ agent, attachments, sourcePaths: ['rel.png', absImg] })
      expect(refs).toHaveLength(2)
      expect(refs[0]!.mediaType).toBe('image/png')
      expect(refs[1]!.mediaType).toBe('image/png')

      await expect(resolveReferences({ agent, attachments, sourcePaths: Array.from({ length: 10 }, () => absImg) }))
        .rejects.toThrow(/at most 9/)
      await expect(resolveReferences({ agent, attachments, sourcePaths: [join(dir, 'missing.png')] }))
        .rejects.toThrow(/does not exist/)
      await expect(resolveReferences({ agent, attachments, sourcePaths: [badTxt] }))
        .rejects.toThrow(/not a PNG, JPEG, or WebP/)
      await expect(resolveReferences({ agent, attachments })).resolves.toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('resolveApiKey AutoDL env fallback', () => {
  it('prefers ctx.credentials and falls back to AUTODL_TOKEN / AUTODL_ART_TOKEN for AutoDL key refs', async () => {
    const missingCtx = { credentials: { resolve: async () => undefined } } as never
    vi.stubEnv('AUTODL_TOKEN', 'env-primary-tok')
    vi.stubEnv('AUTODL_ART_TOKEN', 'env-art-tok')

    await expect(resolveApiKey(missingCtx, 'AUTODL_TOKEN')).resolves.toBe('env-primary-tok')
    await expect(resolveApiKey(missingCtx, 'AUTODL_ART_TOKEN')).resolves.toBe('env-primary-tok')

    vi.stubEnv('AUTODL_TOKEN', '')
    await expect(resolveApiKey(missingCtx, 'AUTODL_TOKEN')).resolves.toBe('env-art-tok')

    // Non-AutoDL key refs must NOT fall back to AUTODL_TOKEN.
    await expect(resolveApiKey(missingCtx, 'VIDEO_GEN_KEY_OTHER')).resolves.toBeUndefined()

    // Stored credential always wins over env fallback.
    const storedCtx = { credentials: { resolve: async () => ({ value: 'stored-tok' }) } } as never
    await expect(resolveApiKey(storedCtx, 'AUTODL_TOKEN')).resolves.toBe('stored-tok')
  })
})
