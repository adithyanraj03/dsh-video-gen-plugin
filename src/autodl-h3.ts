/**
 * AutoDL Art managed MiniMax H3 workflow driver.
 *
 * Speaks AutoDL Art's ComfyUI workflow endpoints:
 * - `GET  /api/v1/comfyui/comfyui_workflow/list`
 * - `POST /api/v1/comfyui/comfyui_workflow/{workflow_id}`
 * - `GET  /api/v1/comfyui/comfyui_workflow/result/{task_id}`
 *
 * Authorization sends the raw ComfyUI-group token without a `Bearer ` prefix.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_AUTODL_PROMPT_CHARS,
  MAX_AUTODL_REFERENCES,
  type Orientation,
} from './shared.js'
import {
  VideoApiError,
  endpointLabel,
  type ReferenceImage,
  type RemoteVideoJob,
  type VideoApiClient,
} from './video-api.js'

const execFileAsync = promisify(execFile)

/** Default AutoDL Art API base URL. */
export const AUTODL_BASE_URL = 'https://autodl.art'

/** Peak/off-peak per-second CNY rate pair. */
type RatePair = readonly [peak: number, offpeak: number]

export interface AutoDLWorkflowSpec {
  workflowId: string
  category: string
  rates: Record<string, RatePair>
  resolutions: Record<string, string>
  defaultResolution?: string
  omitResolutionWhenUnset?: boolean
  maxSeconds: number
  minImages: number
  maxImages: number
  minAudios: number
  maxAudios: number
  firstLast: boolean
  promptRequired: boolean
  audioDuration: boolean
  mode: boolean
  seed: boolean
  promptLimit: number
}

export interface AutoDLQuote {
  workflowId: string
  resolution: string
  providerResolution?: string
  estimatedCny: number
  worstCny: number
  window: 'peak' | 'offpeak'
  known: boolean
}

/** True when `url` points to AutoDL Art (`autodl.art` or `*.autodl.art`). */
export function isAutoDLBaseUrl(url: string): boolean {
  try {
    const hostname = new URL(url.trim()).hostname.toLowerCase()
    return hostname === 'autodl.art' || hostname.endsWith('.autodl.art')
  } catch {
    return false
  }
}

function plainResolutions(tiers: readonly string[], square: boolean = true): Record<string, string> {
  const out: Record<string, string> = {}
  for (const tier of tiers) {
    for (const suffix of ['横', '竖']) {
      const value = `${tier}${suffix}`
      out[value] = value
    }
    if (square) {
      const value = `${tier}(1:1)`
      out[value] = value
    }
  }
  return out
}

function highResolutions(large768: boolean = true): Record<string, string> {
  const w768 = large768 ? '1376' : '1344'
  return {
    '480p横': '480p横(864*480)',
    '480p竖': '480p竖(480*864)',
    '768p横': `768p横(${w768}*768)`,
    '768p竖': `768p竖(768*${w768})`,
    '1088p横': '1088p横(1920*1088)',
    '1088p竖': '1088p竖(1088*1920)',
    '1440p横': '1440p横(2560*1440)',
    '1440p竖': '1440p竖(1440*2560)',
  }
}

const LOW: Record<string, RatePair> = { '480p': [0.04, 0.03], '768p': [0.05, 0.04] }
const LOW_1080: Record<string, RatePair> = { ...LOW, '1080p': [0.10, 0.06] }
const LOW_1080_V2: Record<string, RatePair> = { ...LOW, '1080p': [0.11, 0.07] }
const ONLY_736: Record<string, RatePair> = { '736p': [0.06, 0.04] }
const HIGH_Z: Record<string, RatePair> = { '480p': [0.05, 0.04], '768p': [0.08, 0.06], '1088p': [0.08, 0.06], '1440p': [0.09, 0.07] }
const HIGH_QUALITY: Record<string, RatePair> = { ...LOW, '1088p': [0.06, 0.05], '1440p': [0.07, 0.06] }
const HIGH_NO_SUBTITLE: Record<string, RatePair> = { '480p': [0.05, 0.04], '768p': [0.06, 0.05], '1088p': [0.07, 0.06], '1440p': [0.08, 0.07] }

function makeSpec(
  workflowId: string,
  category: string,
  rates: Record<string, RatePair>,
  resolutions: Record<string, string>,
  overrides: Partial<Omit<AutoDLWorkflowSpec, 'workflowId' | 'category' | 'rates' | 'resolutions'>> = {},
): AutoDLWorkflowSpec {
  return {
    workflowId,
    category,
    rates,
    resolutions,
    maxSeconds: 15,
    minImages: 0,
    maxImages: 0,
    minAudios: 0,
    maxAudios: 0,
    firstLast: false,
    promptRequired: true,
    audioDuration: false,
    mode: false,
    seed: true,
    promptLimit: MAX_AUTODL_PROMPT_CHARS,
    ...overrides,
  }
}

/** Built-in catalog of all 26 MiniMax H3 AutoDL Art workflow specs and rates. */
export const AUTODL_DEFAULT_WORKFLOWS: Record<string, AutoDLWorkflowSpec> = {
  minimax_h3_lightx2v_no_pic: makeSpec('minimax_h3_lightx2v_no_pic', '文生', LOW, plainResolutions(['480p', '768p'])),
  minimax_h3_lightx2v: makeSpec('minimax_h3_lightx2v', '首尾帧', LOW, plainResolutions(['480p', '768p']), { firstLast: true }),
  minimax_h3_lightx2v_v5: makeSpec('minimax_h3_lightx2v_v5', '多图参考', LOW_1080, plainResolutions(['480p', '768p', '1080p']), { maxSeconds: 10, minImages: 1, maxImages: 9 }),
  minimax_h3_lightx2v_v5_15s: makeSpec('minimax_h3_lightx2v_v5_15s', '多图参考', LOW, plainResolutions(['480p', '768p']), { minImages: 1, maxImages: 9 }),
  minimax_h3_image_audio_to_video: makeSpec('minimax_h3_image_audio_to_video', '图音同步', LOW_1080, plainResolutions(['480p', '768p', '1080p'], false), {
    minImages: 1, maxImages: 1, minAudios: 1, maxAudios: 1, promptRequired: false, audioDuration: true, seed: false,
  }),
  minimax_h3_image_audio_to_video_v2: makeSpec('minimax_h3_image_audio_to_video_v2', '多图多音频', LOW_1080_V2, plainResolutions(['480p', '768p', '1080p'], false), {
    maxSeconds: 10, maxImages: 9, maxAudios: 3,
  }),
  minimax_h3_image_audio_to_video_v2_15s: makeSpec('minimax_h3_image_audio_to_video_v2_15s', '多图多音频', LOW, plainResolutions(['480p', '768p'], false), {
    maxImages: 9, maxAudios: 3,
  }),
  minimax_h3_b99_001: makeSpec('minimax_h3_b99_001', '文生', ONLY_736, plainResolutions(['736p'])),
  minimax_h3_b99_002: makeSpec('minimax_h3_b99_002', '首尾帧', ONLY_736, plainResolutions(['736p']), { firstLast: true }),
  minimax_h3_b99_003_12s: makeSpec('minimax_h3_b99_003_12s', '多图参考', ONLY_736, plainResolutions(['736p']), {
    maxSeconds: 12, minImages: 1, maxImages: 9,
  }),
  minimax_h3_z0901: makeSpec('minimax_h3_z0901', '文生高画质', HIGH_Z, highResolutions(false)),
  minimax_h3_z0902: makeSpec('minimax_h3_z0902', '六图参考', HIGH_Z, highResolutions(true), { minImages: 1, maxImages: 6 }),
  minimax_h3_z0903: makeSpec('minimax_h3_z0903', '六图三音频', HIGH_Z, highResolutions(true), {
    minImages: 1, maxImages: 6, minAudios: 1, maxAudios: 3,
  }),
  minimax_h3_zm_u08: makeSpec('minimax_h3_zm_u08', '多图多音频高速', LOW, plainResolutions(['480p', '768p']), {
    minImages: 1, maxImages: 9, maxAudios: 3,
  }),
  minimax_h3_zm_u24: makeSpec('minimax_h3_zm_u24', '多图多音频升级画质', LOW, plainResolutions(['480p', '768p']), {
    minImages: 1, maxImages: 9, maxAudios: 3,
  }),
  minimax_h3_801: makeSpec('minimax_h3_801', '九图无字幕', HIGH_NO_SUBTITLE, highResolutions(true), {
    minImages: 1, maxImages: 9, mode: true,
  }),
  minimax_h3_802: makeSpec('minimax_h3_802', '九图画质增强', HIGH_QUALITY, highResolutions(true), {
    minImages: 1, maxImages: 9, mode: true,
  }),
  minimax_h3_803: makeSpec('minimax_h3_803', '九图三音画质增强', HIGH_QUALITY, highResolutions(true), {
    minImages: 1, maxImages: 9, maxAudios: 3, mode: true,
  }),
  minimax_h3_zm_u30: makeSpec('minimax_h3_zm_u30', '多图参考', LOW, plainResolutions(['480p', '768p']), {
    defaultResolution: '480p横', maxImages: 9, maxAudios: 3,
  }),
  minimax_h3_804: makeSpec('minimax_h3_804', '九图画质增强', HIGH_QUALITY, highResolutions(true), {
    defaultResolution: '480p横', omitResolutionWhenUnset: true, maxImages: 9, mode: true,
  }),
  minimax_h3_805: makeSpec('minimax_h3_805', '九图三音画质增强', HIGH_QUALITY, highResolutions(true), {
    defaultResolution: '480p横', omitResolutionWhenUnset: true, maxImages: 9, maxAudios: 3, mode: true,
  }),
  minimax_h3_zm_nono: makeSpec('minimax_h3_zm_nono', '多图参考', LOW, plainResolutions(['480p', '768p']), {
    maxImages: 9, maxAudios: 3,
  }),
  minimax_h3_zm_u22: makeSpec('minimax_h3_zm_u22', '多图参考', LOW, plainResolutions(['480p', '768p']), {
    maxImages: 9, maxAudios: 3,
  }),
  minimax_h3_adl_int8: makeSpec('minimax_h3_adl_int8', '文生/多图量化', LOW, plainResolutions(['480p', '768p']), {
    maxImages: 9,
  }),
  minimax_h3_zm_titi: makeSpec('minimax_h3_zm_titi', '多图参考', LOW, plainResolutions(['480p', '768p']), {
    maxImages: 9, maxAudios: 3,
  }),
  minimax_h3_zm_titim: makeSpec('minimax_h3_zm_titim', '多图参考', LOW, plainResolutions(['480p', '768p']), {
    maxImages: 9, maxAudios: 3,
  }),
}

const CONSERVATIVE_UNKNOWN_RATES: RatePair = [0.10, 0.06]
const MAX_DOWNLOAD_VIDEO_URL_CHARS = 4096
const DOWNSCALE_THRESHOLD_BYTES = 1.5 * 1024 * 1024

/** Module-local cache mapping task id -> signed video URL; never exposed in RemoteVideoJob. */
const videoUrlCache = new Map<string, string>()

/** Module-local first-seen timestamp per running task for elapsed progress estimation. */
const runningStartedAt = new Map<string, number>()

/** Clear cached AutoDL task state (intended for tests). */
export function resetAutoDLStateForTest(): void {
  videoUrlCache.clear()
  runningStartedAt.clear()
}

/** Current Asia/Shanghai pricing window (`offpeak` 00:00–07:59, `peak` 08:00–23:59). */
function shanghaiPricingWindow(nowMs: number = Date.now()): 'peak' | 'offpeak' {
  const hour = Math.floor(((nowMs + 8 * 3_600_000) % 86_400_000) / 3_600_000)
  return hour < 8 ? 'offpeak' : 'peak'
}

function roundCny(value: number): number {
  return Math.round(value * 100) / 100
}

function isAutoDLResolutionString(value: string | undefined): boolean {
  if (value === undefined) return false
  const trimmed = value.trim()
  return /[横竖]|\(1:1\)|\b(?:736p|768p|1088p|1440p)\b/i.test(trimmed)
}

/** Map an OpenAI-style size/tier (`720p`, `1280x704`, `1080p竖`) to a workflow's alias. */
function matchWorkflowResolutionAlias(spec: AutoDLWorkflowSpec, raw: string): { alias: string; provider: string } {
  if (raw in spec.resolutions) {
    return { alias: raw, provider: spec.resolutions[raw]! }
  }
  for (const [alias, provider] of Object.entries(spec.resolutions)) {
    if (provider === raw) return { alias, provider }
  }
  // Map common tier/WxH aliases to the closest supported AutoDL resolution alias.
  const keys = Object.keys(spec.resolutions)
  let axis: '横' | '竖' | '(1:1)' = raw.includes('竖') ? '竖' : raw.includes('(1:1)') ? '(1:1)' : '横'
  let wantedTier: string | undefined
  const wxh = /^(\d{2,5})x(\d{2,5})$/i.exec(raw)
  if (wxh !== null) {
    const w = Number(wxh[1])
    const h = Number(wxh[2])
    axis = w === h && keys.some(k => k.includes('(1:1)')) ? '(1:1)' : h > w ? '竖' : '横'
    const shortEdge = Math.min(w, h)
    wantedTier = shortEdge <= 520 ? '480p' : shortEdge <= 820 ? '768p' : shortEdge <= 1152 ? '1088p' : '1440p'
  } else {
    const tierMatch = /^(\d{3,4}p)/i.exec(raw)
    if (tierMatch !== null) {
      const lower = tierMatch[1]!.toLowerCase()
      wantedTier = lower === '720p' ? '768p' : lower === '1080p' ? '1080p' : lower
    }
  }
  if (wantedTier !== undefined) {
    const candidates = wantedTier === '1080p'
      ? ['1080p', '1088p', '768p']
      : wantedTier === '1088p'
        ? ['1088p', '1080p', '768p']
        : wantedTier === '768p'
          ? ['768p', '736p', '480p']
          : [wantedTier]
    for (const tier of candidates) {
      const exactKey = `${tier}${axis}`
      if (exactKey in spec.resolutions) {
        return { alias: exactKey, provider: spec.resolutions[exactKey]! }
      }
      const fallbackAxis = `${tier}横`
      if (fallbackAxis in spec.resolutions) {
        return { alias: fallbackAxis, provider: spec.resolutions[fallbackAxis]! }
      }
    }
  }
  return { alias: raw, provider: raw }
}

/**
 * Estimate cost and resolve the provider resolution enum for an AutoDL H3 workflow.
 * Unknown workflow IDs never throw; they return `known: false` with a conservative quote.
 */
export function quoteAutoDLWorkflow(model: string, seconds: number, resolution?: string): AutoDLQuote {
  const workflowId = model.trim()
  const clampedSeconds = Math.min(15, Math.max(1, Number.isFinite(seconds) ? Math.round(seconds) : 5))
  const window = shanghaiPricingWindow()
  const spec = AUTODL_DEFAULT_WORKFLOWS[workflowId]

  if (spec === undefined) {
    const [peakRate, offpeakRate] = CONSERVATIVE_UNKNOWN_RATES
    const chosenRate = window === 'offpeak' ? offpeakRate : peakRate
    const res = resolution?.trim() || '480p横'
    return {
      workflowId,
      resolution: res,
      providerResolution: res,
      estimatedCny: roundCny(clampedSeconds * chosenRate),
      worstCny: roundCny(clampedSeconds * peakRate),
      window,
      known: false,
    }
  }

  const rawRes = resolution?.trim() ?? ''
  let resolvedAlias: string
  let providerResolution: string | undefined

  if (rawRes.length === 0) {
    resolvedAlias = spec.defaultResolution ?? Object.keys(spec.resolutions)[0] ?? '480p横'
    providerResolution = spec.omitResolutionWhenUnset ? undefined : (spec.resolutions[resolvedAlias] ?? resolvedAlias)
  } else {
    const matched = matchWorkflowResolutionAlias(spec, rawRes)
    resolvedAlias = matched.alias
    providerResolution = matched.provider
  }

  const tierMatch = /^(\d+p)/i.exec(resolvedAlias)
  const tierKey = tierMatch?.[1]?.toLowerCase() ?? ''
  const rates = spec.rates[tierKey] ?? Object.values(spec.rates)[0] ?? CONSERVATIVE_UNKNOWN_RATES
  const [peakRate, offpeakRate] = rates
  const chosenRate = window === 'offpeak' ? offpeakRate : peakRate

  return {
    workflowId,
    resolution: resolvedAlias,
    ...(providerResolution === undefined ? {} : { providerResolution }),
    estimatedCny: roundCny(clampedSeconds * chosenRate),
    worstCny: roundCny(clampedSeconds * peakRate),
    window,
    known: true,
  }
}

function autodlOrigin(baseURL: string): string {
  return baseURL.trim().replace(/\/+$/, '').replace(/\/api\/v1$/i, '')
}

function deadline(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const abort = (reason: unknown): void => {
    if (!controller.signal.aborted) controller.abort(reason)
  }
  const timer = setTimeout(() => abort(new Error(`request timed out after ${String(timeoutMs)}ms`)), timeoutMs)
  const onAbort = (): void => abort(signal?.reason ?? new Error('aborted'))
  if (signal !== undefined) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    },
  }
}

async function autodlRequestJson(client: VideoApiClient, method: 'GET' | 'POST', path: string, options: {
  body?: unknown
  signal?: AbortSignal | undefined
  timeoutMs?: number
} = {}): Promise<Record<string, unknown>> {
  const origin = autodlOrigin(client.baseURL)
  const timer = deadline(options.signal, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
  const headers: Record<string, string> = {
    // AutoDL ComfyUI workflow API expects the raw token without "Bearer ".
    authorization: client.token,
    accept: 'application/json',
  }
  let payload: string | undefined
  if (options.body !== undefined) {
    payload = JSON.stringify(options.body)
    headers['content-type'] = 'application/json'
  }
  const init: RequestInit = {
    method,
    headers,
    signal: timer.signal,
    ...(payload === undefined ? {} : { body: payload }),
  }
  let response: Response
  try {
    response = await client.fetchFn(`${origin}${path}`, init)
  } catch (error) {
    if (options.signal?.aborted === true) throw error
    throw new VideoApiError(
      `${method} ${path} could not reach ${endpointLabel(origin)}: ${error instanceof Error ? error.message : String(error)}`,
      0,
      'network',
      true,
    )
  } finally {
    timer.dispose()
  }

  const text = await response.text()
  let parsed: unknown
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      if (!response.ok) {
        throw new VideoApiError(`${method} ${path} failed with HTTP ${String(response.status)}.`, response.status, `http_${String(response.status)}`, response.status >= 500)
      }
      throw new VideoApiError(`${method} ${path} returned a body that is not JSON.`, 502, 'invalid_json', true)
    }
  }

  const record = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
  const msg = typeof record.msg === 'string' ? record.msg : typeof record.message === 'string' ? record.message : ''
  const codeStr = typeof record.code === 'string' ? record.code : ''

  if (!response.ok) {
    const retryable = response.status >= 500 || response.status === 429
    if (response.status === 401 || response.status === 403) {
      throw new VideoApiError(
        `${method} ${path}: AutoDL rejected the token${msg ? ` (${msg})` : ''}. Check AUTODL_TOKEN in Settings > Plugins > Video generation.`,
        response.status,
        codeStr || `http_${String(response.status)}`,
        false,
      )
    }
    throw new VideoApiError(
      `${method} ${path} failed with HTTP ${String(response.status)}${msg ? ` (${msg})` : ''}.`,
      response.status,
      codeStr || `http_${String(response.status)}`,
      retryable,
    )
  }

  if (codeStr.length > 0 && codeStr !== 'Success') {
    throw new VideoApiError(
      `${method} ${path} rejected by AutoDL (${codeStr}${msg ? `: ${msg}` : ''}).`,
      400,
      codeStr,
      false,
    )
  }

  return record
}

/** List workflow ids from AutoDL Art (`GET /api/v1/comfyui/comfyui_workflow/list`). */
export async function autodlListModels(client: VideoApiClient, signal?: AbortSignal): Promise<string[]> {
  const payload = await autodlRequestJson(client, 'GET', '/api/v1/comfyui/comfyui_workflow/list', { signal })
  const data = payload.data
  let items: unknown[] = []
  if (Array.isArray(data)) {
    items = data
  } else if (typeof data === 'object' && data !== null) {
    const obj = data as Record<string, unknown>
    if (Array.isArray(obj.list)) items = obj.list
    else if (Array.isArray(obj.workflows)) items = obj.workflows
    else if (Array.isArray(obj.items)) items = obj.items
  }
  const models: string[] = []
  for (const item of items) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed.length > 0) models.push(trimmed)
      continue
    }
    if (typeof item === 'object' && item !== null) {
      const entry = item as Record<string, unknown>
      const id = typeof entry.workflow_id === 'string'
        ? entry.workflow_id
        : typeof entry.id === 'string'
          ? entry.id
          : typeof entry.name === 'string'
            ? entry.name
            : ''
      if (id.trim().length > 0) models.push(id.trim())
    }
  }
  return models
}

/** Optionally downscale images larger than 1.5 MB via ffmpeg; gracefully falls back to original bytes. */
async function maybeDownscaleReference(ref: ReferenceImage): Promise<ReferenceImage> {
  if (ref.data.byteLength <= DOWNSCALE_THRESHOLD_BYTES) return ref
  let dir: string | undefined
  try {
    dir = await mkdtemp(join(tmpdir(), 'autodl-ref-'))
    const ext = ref.mediaType === 'image/png' ? 'png' : ref.mediaType === 'image/webp' ? 'webp' : 'jpg'
    const inputPath = join(dir, `in.${ext}`)
    const outputPath = join(dir, 'out.jpg')
    await writeFile(inputPath, ref.data)
    await execFileAsync('ffmpeg', [
      '-y',
      '-i', inputPath,
      '-vf', "scale='min(1600,iw)':-2",
      '-q:v', '4',
      outputPath,
    ], { timeout: 15_000 })
    const scaled = new Uint8Array(await readFile(outputPath))
    if (scaled.byteLength > 0 && scaled.byteLength < ref.data.byteLength) {
      return {
        data: scaled,
        mediaType: 'image/jpeg',
        name: ref.name.replace(/\.[^.]+$/, '.jpg'),
      }
    }
  } catch {
    // Missing or failing ffmpeg must never block video submission or unit tests.
  } finally {
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
  return ref
}

function toDataUrl(ref: ReferenceImage): string {
  return `data:${ref.mediaType};base64,${Buffer.from(ref.data).toString('base64')}`
}

function resolveRequestResolution(
  model: string,
  request: { size?: string | undefined; orientation?: Orientation | undefined; resolutionOverride?: string | undefined },
): string | undefined {
  const override = request.resolutionOverride?.trim()
  if (override !== undefined && override.length > 0) return override
  const spec = AUTODL_DEFAULT_WORKFLOWS[model]
  const size = request.size?.trim()
  if (spec?.omitResolutionWhenUnset) {
    return isAutoDLResolutionString(size) ? size : undefined
  }
  if (size !== undefined && size.length > 0) {
    if (!/[横竖]|\(1:1\)/.test(size) && request.orientation !== undefined) {
      const axis = request.orientation === 'portrait' ? '竖' : '横'
      if (/^\d{3,4}p$/i.test(size)) return `${size.toLowerCase()}${axis}`
    }
    return size
  }
  return undefined
}

/** Submit one AutoDL Art H3 workflow job (`POST /api/v1/comfyui/comfyui_workflow/{model}`). */
export async function autodlCreateVideo(
  client: VideoApiClient,
  request: {
    model: string
    prompt: string
    seconds?: number | undefined
    size?: string | undefined
    orientation?: Orientation | undefined
    seed?: number | undefined
    resolutionOverride?: string | undefined
    mode?: string | undefined
  },
  options: {
    reference?: ReferenceImage | undefined
    references?: ReferenceImage[] | undefined
    signal?: AbortSignal | undefined
  } = {},
): Promise<RemoteVideoJob> {
  const model = request.model.trim()
  if (model.length === 0) throw new VideoApiError('AutoDL H3 requires a workflow id as model.', 400, 'invalid_model', false)
  const spec = AUTODL_DEFAULT_WORKFLOWS[model]
  const prompt = request.prompt.trim()
  if ((spec?.promptRequired ?? true) && prompt.length === 0) {
    throw new Error('video generation needs a non-empty prompt describing the motion and the sound.')
  }
  if (prompt.length > MAX_AUTODL_PROMPT_CHARS) {
    throw new Error(`video prompt is ${String(prompt.length)} characters; AutoDL H3 supports at most ${String(MAX_AUTODL_PROMPT_CHARS)} characters.`)
  }

  const rawDuration = request.seconds ?? 5
  const duration = Math.min(15, Math.max(1, Number.isFinite(rawDuration) ? Math.round(rawDuration) : 5))

  const refs = options.references !== undefined && options.references.length > 0
    ? options.references
    : options.reference !== undefined
      ? [options.reference]
      : []
  if (refs.length > MAX_AUTODL_REFERENCES) {
    throw new Error(`AutoDL H3 accepts at most ${String(MAX_AUTODL_REFERENCES)} reference images (got ${String(refs.length)}).`)
  }

  const resInput = resolveRequestResolution(model, request)
  const quote = quoteAutoDLWorkflow(model, duration, resInput)

  const body: Record<string, unknown> = {
    prompt,
    duration,
  }
  if (quote.providerResolution !== undefined) {
    body.resolution = quote.providerResolution
  }
  if (request.seed !== undefined && Number.isInteger(request.seed)) {
    body.seed = request.seed
  }
  if (request.mode !== undefined && request.mode.trim().length > 0) {
    body.mode = request.mode.trim()
  }

  if (refs.length > 0) {
    const processed = await Promise.all(refs.map(maybeDownscaleReference))
    const dataUrls = processed.map(toDataUrl)
    const isFirstLast = (model === 'minimax_h3_b99_002' || model === 'minimax_h3_lightx2v') && dataUrls.length === 2
    if (isFirstLast) {
      body.first_frame = dataUrls[0]
      body.last_frame = dataUrls[1]
    } else {
      for (let i = 0; i < dataUrls.length; i += 1) {
        body[`ref_image_${String(i)}`] = dataUrls[i]
      }
    }
  }

  const payload = await autodlRequestJson(client, 'POST', `/api/v1/comfyui/comfyui_workflow/${encodeURIComponent(model)}`, {
    body,
    signal: options.signal,
  })
  const data = typeof payload.data === 'object' && payload.data !== null ? payload.data as Record<string, unknown> : payload
  const taskId = typeof data.task_id === 'string'
    ? data.task_id.trim()
    : typeof data.id === 'string'
      ? data.id.trim()
      : ''
  if (taskId.length === 0) {
    throw new VideoApiError('AutoDL H3 replied without a task_id.', 502, 'invalid_job', true)
  }

  return {
    id: taskId,
    status: 'queued',
    progress: 5,
    stage: 'Queued on AutoDL H3',
    model,
    prompt,
    seconds: duration,
    ...(quote.providerResolution === undefined ? {} : { size: quote.resolution }),
    fromPicture: refs.length > 0,
  }
}

function estimateRunningProgress(id: string, serverDurationSec: unknown): number {
  let elapsedSec: number
  if (typeof serverDurationSec === 'number' && Number.isFinite(serverDurationSec) && serverDurationSec >= 0) {
    elapsedSec = serverDurationSec
  } else {
    const now = Date.now()
    const started = runningStartedAt.get(id) ?? now
    if (!runningStartedAt.has(id)) runningStartedAt.set(id, started)
    elapsedSec = Math.max(0, (now - started) / 1000)
  }
  return Math.min(88, Math.max(20, Math.round(20 + 68 * (1 - Math.exp(-elapsedSec / 60)))))
}

function extractVideoUrl(data: Record<string, unknown>): string | undefined {
  const results = Array.isArray(data.results) ? data.results : []
  for (const item of results) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as Record<string, unknown>
    const kind = typeof entry.type === 'string' ? entry.type.toLowerCase() : ''
    if (kind.length > 0 && kind !== 'video') continue
    if (typeof entry.url === 'string' && entry.url.trim().length > 0) return entry.url.trim()
  }
  if (typeof data.video_url === 'string' && data.video_url.trim().length > 0) {
    return data.video_url.trim()
  }
  return undefined
}

/** Poll one AutoDL Art H3 workflow job (`GET /api/v1/comfyui/comfyui_workflow/result/{id}`). */
export async function autodlGetVideo(client: VideoApiClient, id: string, signal?: AbortSignal): Promise<RemoteVideoJob> {
  const payload = await autodlRequestJson(client, 'GET', `/api/v1/comfyui/comfyui_workflow/result/${encodeURIComponent(id)}`, { signal })
  const data = typeof payload.data === 'object' && payload.data !== null ? payload.data as Record<string, unknown> : payload
  const rawStatus = typeof data.status === 'string' ? data.status.trim().toUpperCase() : 'QUEUED'

  const videoUrl = extractVideoUrl(data)
  if (videoUrl !== undefined) {
    videoUrlCache.set(id, videoUrl)
  }

  if (rawStatus === 'QUEUED' || rawStatus === 'PENDING' || rawStatus === 'WAITING') {
    return {
      id,
      status: 'queued',
      progress: 10,
      stage: 'Queued on AutoDL H3',
    }
  }
  if (rawStatus === 'RUNNING' || rawStatus === 'PROCESSING' || rawStatus === 'IN_PROGRESS') {
    return {
      id,
      status: 'in_progress',
      progress: estimateRunningProgress(id, data.duration),
      stage: 'Rendering video and sound on AutoDL H3',
    }
  }
  if (rawStatus === 'SUCCESS' || rawStatus === 'COMPLETED' || rawStatus === 'SUCCEEDED') {
    runningStartedAt.delete(id)
    return {
      id,
      status: 'completed',
      progress: 100,
      stage: 'Completed',
    }
  }
  if (rawStatus === 'CANCELLED' || rawStatus === 'CANCELED') {
    runningStartedAt.delete(id)
    return {
      id,
      status: 'cancelled',
      progress: 0,
      stage: 'cancelled',
    }
  }
  if (rawStatus === 'FAILED' || rawStatus === 'ERROR') {
    runningStartedAt.delete(id)
    const errMessage = typeof data.err_msg === 'string'
      ? data.err_msg
      : typeof data.error === 'string'
        ? data.error
        : typeof data.message === 'string'
          ? data.message
          : typeof data.fail_reason === 'string'
            ? data.fail_reason
            : 'AutoDL H3 task failed'
    return {
      id,
      status: 'failed',
      progress: 0,
      error: { code: 'engine_error', message: errMessage },
    }
  }

  return {
    id,
    status: 'in_progress',
    progress: estimateRunningProgress(id, data.duration),
    stage: 'Rendering video and sound on AutoDL H3',
  }
}

/** AutoDL Art does not expose a remote job list endpoint. */
export async function autodlListVideos(_client: VideoApiClient, _limit?: number, _signal?: AbortSignal): Promise<RemoteVideoJob[]> {
  return []
}

/** AutoDL Art does not expose a remote cancel endpoint; local tracking handles cancellation. */
export async function autodlCancelVideo(_client: VideoApiClient, _id: string, _signal?: AbortSignal): Promise<void> {
  return undefined
}

function isPrivateOrReservedIpv4(host: string): boolean {
  const parts = host.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = parts as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  return false
}

function isPrivateOrReservedIp(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase()
  const ver = isIP(clean)
  if (ver === 4) return isPrivateOrReservedIpv4(clean)
  if (ver === 6) {
    if (clean === '::' || clean === '::1') return true
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true
    if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) return true
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(clean)
    if (mapped?.[1] !== undefined) return isPrivateOrReservedIpv4(mapped[1])
  }
  return false
}

/** Ensure the signed download URL is public HTTPS with no credentials or local/private host. */
export function validateAutoDLDownloadUrl(rawUrl: string): string {
  if (rawUrl.length === 0 || rawUrl.length > MAX_DOWNLOAD_VIDEO_URL_CHARS) {
    throw new VideoApiError('AutoDL video URL is missing or too long.', 502, 'invalid_video_url', false)
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new VideoApiError('AutoDL video URL is malformed.', 502, 'invalid_video_url', false)
  }
  const host = parsed.hostname.toLowerCase()
  if (parsed.protocol !== 'https:' || host.length === 0 || parsed.username.length > 0 || parsed.password.length > 0) {
    throw new VideoApiError('AutoDL video URL must be a public HTTPS URL without credentials.', 400, 'unsafe_video_url', false)
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new VideoApiError('AutoDL video URL must use HTTPS port 443.', 400, 'unsafe_video_url', false)
  }
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || isPrivateOrReservedIp(host)
  ) {
    throw new VideoApiError('AutoDL video URL must not point to a local or private network address.', 400, 'unsafe_video_url', false)
  }
  return parsed.href
}

/** Download the completed video bytes or reject thumbnail requests with an ignorable 404. */
export async function autodlDownloadContent(
  client: VideoApiClient,
  id: string,
  options: {
    kind?: 'video' | 'thumbnail'
    maxBytes: number
    signal?: AbortSignal
    timeoutMs?: number
  },
): Promise<Uint8Array> {
  const kind = options.kind ?? 'video'
  if (kind === 'thumbnail') {
    throw new VideoApiError('AutoDL H3 does not provide a separate thumbnail endpoint.', 404, 'no_thumbnail', false)
  }

  let rawUrl = videoUrlCache.get(id)
  if (rawUrl === undefined) {
    await autodlGetVideo(client, id, options.signal)
    rawUrl = videoUrlCache.get(id)
  }
  if (rawUrl === undefined) {
    throw new VideoApiError('AutoDL H3 completed job has no downloadable video URL.', 404, 'no_video', false)
  }

  const safeUrl = validateAutoDLDownloadUrl(rawUrl)
  const timer = deadline(options.signal, options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS)
  let response: Response
  try {
    response = await client.fetchFn(safeUrl, {
      method: 'GET',
      redirect: 'error',
      signal: timer.signal,
    })
  } catch (error) {
    if (options.signal?.aborted === true) throw error
    throw new VideoApiError(
      `GET video download could not reach ${endpointLabel(safeUrl)}: ${error instanceof Error ? error.message : String(error)}`,
      0,
      'network',
      true,
    )
  } finally {
    timer.dispose()
  }

  if (!response.ok) {
    throw new VideoApiError(
      `GET video download failed with HTTP ${String(response.status)}.`,
      response.status,
      `http_${String(response.status)}`,
      response.status >= 500,
    )
  }

  const declared = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > options.maxBytes) {
    throw new VideoApiError(
      `the clip is ${String(Math.round(declared / 1_048_576))} MB, over the configured ${String(Math.round(options.maxBytes / 1_048_576))} MB limit.`,
      413,
      'too_large',
      false,
    )
  }

  let data: Uint8Array
  if (response.body !== null && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > options.maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new VideoApiError(
          `the clip exceeded the configured ${String(Math.round(options.maxBytes / 1_048_576))} MB limit.`,
          413,
          'too_large',
          false,
        )
      }
      chunks.push(value)
    }
    data = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      data.set(chunk, offset)
      offset += chunk.byteLength
    }
  } else {
    data = new Uint8Array(await response.arrayBuffer())
    if (data.byteLength > options.maxBytes) {
      throw new VideoApiError(
        `the clip is ${String(Math.round(data.byteLength / 1_048_576))} MB, over the configured ${String(Math.round(options.maxBytes / 1_048_576))} MB limit.`,
        413,
        'too_large',
        false,
      )
    }
  }

  if (data.byteLength === 0) {
    throw new VideoApiError('the AutoDL video download returned an empty body.', 502, 'empty_body', true)
  }
  return data
}
