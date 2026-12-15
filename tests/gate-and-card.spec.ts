import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, renderPrepareResult } from '../src/index.js'
import { createVideoResultDefinition, videoResultsFromPtcDispatch } from '../src/client/video-result-node.js'
import { readVideoMeta, videoMetaFromPresentation } from '../src/client/video-toolview.js'

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00, 0x40,
  0x08, 0x06, 0x00, 0x00, 0x00, 0xaa, 0x69, 0x71, 0xde,
])

afterEach(() => {
  vi.unstubAllGlobals()
})

function fakeHost(options: { userQuestions?: unknown } = {}) {
  const tools: Record<string, {
    name: string
    execute: (args: unknown, exec: unknown) => Promise<unknown>
    output?: {
      render?: (args: unknown, value: unknown) => Array<{ type: string; text: string }>
      presentationMeta?: (args: unknown, value: unknown) => Record<string, unknown>
    }
  }> = {}
  const ctx: Record<string, unknown> = {
    tools: { register: (tool: never) => { const record = tool as { name: string }; tools[record.name] = tool as never } },
    attachments: { readImage: async () => { throw new Error('unused') } },
    credentials: { resolve: async () => ({ value: 'fake-token' }) },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    inject: () => undefined,
    effect: () => () => undefined,
    connection: { requestRejection: () => undefined },
    get: (key: string) => (key === 'userQuestions' ? options.userQuestions : undefined),
  }
  return { ctx: ctx as never, tools }
}

describe('vgen hard confirmation gate', () => {
  it('blocks direct generate_video calls with zero network requests when unconfirmed', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('network must never be reached when gate blocks')
    })
    vi.stubGlobal('fetch', fetchSpy)

    const { ctx, tools } = fakeHost()
    apply(ctx, {
      baseUrl: 'https://autodl.art',
      model: '2054565448536064002',
      saveToWorkspace: false,
    })

    await expect(tools.generate_video!.execute(
      { prompt: 'camera pans across neon alley', wait: 'none' },
      { signal: new AbortController().signal },
    )).rejects.toThrow(/awaiting_confirmation|prepare_video/)

    await expect(tools.generate_video!.execute(
      { prompt: 'camera pans across neon alley', plan_id: 'plan_forged', user_confirmed: false, wait: 'none' },
      { signal: new AbortController().signal },
    )).rejects.toThrow(/awaiting_confirmation|prepare_video/)

    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('prepare_video performs zero network calls, validates multi-images & PLAN-* placeholders, estimates cost, and issues plan_id', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('prepare_video must never call fetch')
    })
    vi.stubGlobal('fetch', fetchSpy)

    const ws = await mkdtemp(join(tmpdir(), 'vgen-ws-'))
    await writeFile(join(ws, 'f1.png'), TINY_PNG)
    await writeFile(join(ws, 'f2.png'), TINY_PNG)
    const exec = {
      signal: new AbortController().signal,
      agent: { session: { deriveMessages: () => [], header: { cwd: ws } } },
    }

    const { ctx, tools } = fakeHost()
    apply(ctx, {
      baseUrl: 'https://autodl.art',
      model: '2054565448536064002',
      maxEstimatedCny: 10,
      saveToWorkspace: false,
    } as never)

    await expect(tools.prepare_video!.execute(
      { prompt: 'shot 1', source_paths: ['PLAN-H01-01'] },
      exec,
    )).rejects.toThrow(/PLAN-/i)

    await expect(tools.prepare_video!.execute(
      { prompt: 'shot 1', source_paths: ['missing.png'] },
      exec,
    )).rejects.toThrow(/does not exist/)

    const prepared = await tools.prepare_video!.execute({
      prompt: 'rainy street chase',
      seconds: 5,
      resolution: '480p横',
      mode: '高速模式',
      source_paths: ['f1.png', 'f2.png'],
      workflow_stage: '05-质检通过',
      container_id: 'H01',
    }, exec) as Record<string, unknown>

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(prepared.status).toBe('awaiting_user_choice')
    expect(typeof prepared.planId).toBe('string')
    expect(prepared.referenceCount).toBe(2)
    expect((prepared.referenceSources as string[])).toHaveLength(2)
    expect(typeof prepared.estimatedCny).toBe('number')
    expect((prepared.estimatedCny as number)).toBeGreaterThan(0)
    expect(prepared.promptChars).toBe('rainy street chase'.length)

    const text = renderPrepareResult(prepared as never)
    expect(text).toContain(String(prepared.planId))
    expect(text).toContain('awaiting_user_choice')
    expect(text).toContain('ask_user_question')

    const meta = tools.prepare_video!.output?.presentationMeta?.({}, prepared)
    expect(meta?.kind).toBe('dsh-video-gen-prepare')
    expect(readVideoMeta({ meta })).toMatchObject({ kind: 'dsh-video-gen-prepare', planId: prepared.planId, referenceCount: 2 })
  })

  it('enforces maxEstimatedCny in prepare_video', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    const { ctx, tools } = fakeHost()
    apply(ctx, {
      baseUrl: 'https://autodl.art',
      model: '2054565448536064002',
      maxEstimatedCny: 0.01,
      saveToWorkspace: false,
    } as never)

    await expect(tools.prepare_video!.execute(
      { prompt: 'expensive shot', seconds: 10 },
      { signal: new AbortController().signal },
    )).rejects.toThrow(/maxEstimatedCny/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('allows generate_video once with valid plan_id + user_confirmed=true and rejects reuse or parameter tampering', async () => {
    const uuid = '123e4567-e89b-12d3-a456-426614174000'
    const fetchSpy = vi.fn(async (input: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
        return new Response(JSON.stringify({ id: uuid, status: 'queued', progress: 0 }), { status: 200 })
      }
      return new Response(JSON.stringify({ id: uuid, status: 'cancelled', progress: 0 }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchSpy)
    const postCalls = () => fetchSpy.mock.calls.filter(([, init]) => (init?.method ?? 'GET').toUpperCase() === 'POST')

    const { ctx, tools } = fakeHost()
    apply(ctx, {
      baseUrl: 'https://video.test/v1',
      model: 'video-model',
      saveToWorkspace: false,
    })

    const plan = await tools.prepare_video!.execute(
      { prompt: 'drone flyover', seconds: 5 },
      { signal: new AbortController().signal },
    ) as { planId: string }

    // Parameter mismatch must be rejected without touching network or consuming wrong call
    await expect(tools.generate_video!.execute(
      { prompt: 'tampered prompt', seconds: 5, plan_id: plan.planId, user_confirmed: true, wait: 'none' },
      { signal: new AbortController().signal },
    )).rejects.toThrow(/does not match/)
    expect(postCalls()).toHaveLength(0)

    // Exact match passes and submits once
    const result = await tools.generate_video!.execute(
      { prompt: 'drone flyover', seconds: 5, plan_id: plan.planId, user_confirmed: true, wait: 'none' },
      { signal: new AbortController().signal },
    ) as { jobId: string }
    expect(result.jobId).toBe(uuid)
    expect(postCalls()).toHaveLength(1)

    // Reusing the same plan_id must be rejected with zero extra POST calls
    await expect(tools.generate_video!.execute(
      { prompt: 'drone flyover', seconds: 5, plan_id: plan.planId, user_confirmed: true, wait: 'none' },
      { signal: new AbortController().signal },
    )).rejects.toThrow(/already-consumed|Invalid/)
    expect(postCalls()).toHaveLength(1)
  })

  it('supports host userQuestions duck-typing when present', async () => {
    const fetchSpy = vi.fn(async (_input: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
        return new Response(JSON.stringify({ id: 'video_q1', status: 'queued', progress: 0 }), { status: 200 })
      }
      return new Response(JSON.stringify({ id: 'video_q1', status: 'cancelled', progress: 0 }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchSpy)
    const postCalls = () => fetchSpy.mock.calls.filter(([, init]) => (init?.method ?? 'GET').toUpperCase() === 'POST')

    const declinedHost = fakeHost({ userQuestions: { ask: async () => ({ confirmed: false }) } })
    apply(declinedHost.ctx, { baseUrl: 'https://video.test/v1', model: 'm', saveToWorkspace: false })
    await expect(declinedHost.tools.generate_video!.execute(
      { prompt: 'declined shot', wait: 'none' },
      { signal: new AbortController().signal },
    )).rejects.toThrow(/not approved/)
    expect(postCalls()).toHaveLength(0)

    const approvedHost = fakeHost({ userQuestions: { ask: async () => ({ confirmed: true }) } })
    apply(approvedHost.ctx, { baseUrl: 'https://video.test/v1', model: 'm', saveToWorkspace: false })
    const res = await approvedHost.tools.generate_video!.execute(
      { prompt: 'approved shot', wait: 'none' },
      { signal: new AbortController().signal },
    ) as { jobId: string }
    expect(res.jobId).toBe('video_q1')
    expect(postCalls()).toHaveLength(1)
  })
})

describe('UUID promotion & inline video card metadata', () => {
  it('promotes AutoDL UUID jobs in PTC dispatch and conversation node definitions', () => {
    const uuid = 'a1b2c3d4-e5f6-4789-abcd-ef0123456789'
    const event = {
      type: 'tool/ptc-dispatch',
      seq: 42,
      data: {
        subCallId: 'sub-uuid-1',
        name: 'generate_video',
        isError: false,
        content: [{ type: 'text', text: `Video ready (5s at 480p横, 3 ref(s), est. ¥0.90) as job ${uuid}.\nPrompt: neon rain` }],
        arguments: { prompt: 'neon rain', seconds: 5, model: '2054565448536064002', source_paths: ['1.png', '2.png', '3.png'] },
      },
    }

    const parsed = videoResultsFromPtcDispatch(event)
    expect(parsed).toEqual([{
      jobId: uuid,
      status: 'completed',
      prompt: 'neon rain',
      model: '2054565448536064002',
      seconds: 5,
      referenceCount: 3,
    }])

    const def = createVideoResultDefinition()
    expect(def.match(event)).toEqual({ id: 'ptc:sub-uuid-1', role: 'start' })
    const state = def.start({ key: 'k', id: 'ptc:sub-uuid-1', matches: [], start: { event, location: undefined } }, { event, location: undefined }, undefined)
    const node = def.buildViewNode({ key: 'k', id: 'ptc:sub-uuid-1', matches: [], state })
    expect(node).toMatchObject({
      kind: 'dsh-video-result',
      target: 'chat',
      location: { kind: 'session' },
      data: {
        results: [{ jobId: uuid, status: 'completed', referenceCount: 3 }],
      },
    })

    const meta = videoMetaFromPresentation({
      jobId: uuid,
      status: 'completed',
      prompt: 'neon rain',
      model: '2054565448536064002',
      referenceCount: 3,
      estimatedCny: 0.9,
      workflowResolution: '480p横',
    })
    expect(meta).toMatchObject({
      jobId: uuid,
      model: '2054565448536064002',
      referenceCount: 3,
      estimatedCny: 0.9,
      workflowResolution: '480p横',
    })
  })
})
