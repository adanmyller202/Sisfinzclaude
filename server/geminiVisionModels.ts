import { GoogleGenAI } from '@google/genai';

const DISCOVERY_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEAD_MODEL_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const RATE_LIMIT_COOLDOWN_MS = 65 * 1000; // 65 seconds
const DISCOVERY_TIMEOUT_MS = 3500;

// Start with models proven to work with the server's GEMINI_API_KEY + Google's rolling aliases
// (which automatically point to the latest active Flash models when older ones are retired).
const STATIC_FALLBACK_MODELS = [
  'gemini-3.1-flash-lite',
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemma-3-27b-it',
  'gemma-3-12b-it',
];

const EXCLUDED_MODEL_PATTERN =
  /(embedding|aqa|imagen|veo|tts|audio|live|robotics|computer-use|deep-research|learnlm|vision-pro|gemini-1\.0|gemini-1\.5|gemma-2|gemma-3-1b|nano-banana|genie|omni)/i;

const PAID_ONLY_PATTERN =
  /(-pro\b|pro-preview|gemini-4-carbon|gemini-4-argon|gemini-4-neon)/i;

interface DiscoveredCache {
  models: string[];
  fetchedAt: number;
}

let discoveredCache: DiscoveredCache | null = null;
let lastHealthyModel: string | null = null;
const deadModelsUntil = new Map<string, number>();
const rateLimitedUntil = new Map<string, number>();

function getEnvConfiguredModels(): string[] {
  const raw =
    process.env.GEMINI_VISION_MODELS ||
    process.env.GEMINI_VISION_MODEL ||
    '';
  return raw
    .split(',')
    .map((m) => m.trim().replace(/^models\//, ''))
    .filter(Boolean);
}

function getAvailableApiKeys(primaryKey: string): string[] {
  const candidates = [
    primaryKey,
    process.env.GEMINI_API_KEY_FALLBACK || '',
    process.env.GEMINI_API_KEY_2 || '',
  ]
    .map((k) => k.trim())
    .filter(Boolean);
  return Array.from(new Set(candidates));
}

function isModelDead(modelName: string, now: number): boolean {
  const until = deadModelsUntil.get(modelName);
  if (!until) return false;
  if (now >= until) {
    deadModelsUntil.delete(modelName);
    return false;
  }
  return true;
}

function isModelRateLimited(modelName: string, now: number): boolean {
  const until = rateLimitedUntil.get(modelName);
  if (!until) return false;
  if (now >= until) {
    rateLimitedUntil.delete(modelName);
    return false;
  }
  return true;
}

function isGemmaModel(modelName: string): boolean {
  return modelName.toLowerCase().startsWith('gemma-');
}

function classifyError(err: any): 'invalid_key' | 'dead' | 'rate_limit' | 'timeout' | 'other' {
  const status = Number(err?.status || err?.code || 0);
  const msg = String(err?.message || err || '').toLowerCase();

  // Only treat as invalid_key when Google explicitly rejects the API key itself.
  // A 403 PERMISSION_DENIED on a specific model must NOT abort other models!
  if (
    status === 401 ||
    msg.includes('api_key_invalid') ||
    msg.includes('api key not valid') ||
    msg.includes('api key expired')
  ) {
    return 'invalid_key';
  }

  if (
    status === 403 ||
    status === 404 ||
    msg.includes('permission_denied') ||
    msg.includes('403') ||
    msg.includes('404') ||
    msg.includes('not found') ||
    msg.includes('not supported') ||
    msg.includes('deprecated') ||
    msg.includes('retired') ||
    msg.includes('no longer available') ||
    msg.includes('does not exist')
  ) {
    return 'dead';
  }

  if (
    status === 429 ||
    msg.includes('429') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota') ||
    msg.includes('rate limit')
  ) {
    return 'rate_limit';
  }

  if (msg.includes('timeout')) {
    return 'timeout';
  }

  return 'other';
}

function scoreDiscoveredModel(name: string): number {
  const lower = name.toLowerCase();

  // Deprioritize paid-only models so free-tier keys don't burn attempts on instant 429s
  if (PAID_ONLY_PATTERN.test(lower)) {
    return -500;
  }

  // Prioritize proven active model + Google rolling aliases first
  const exactScores: Record<string, number> = {
    'gemini-3.1-flash-lite': 1020,
    'gemini-flash-latest': 1010,
    'gemini-flash-lite-latest': 1000,
    'gemini-2.5-flash': 980,
    'gemini-2.5-flash-lite': 970,
    'gemini-3-flash-preview': 950,
    'gemini-3.5-flash-lite': 920,
    'gemini-3.8-flash': 910,
    'gemini-3.6-flash': 900,
    'gemma-3-27b-it': 840,
    'gemma-3-12b-it': 830,
  };
  if (exactScores[lower] !== undefined) {
    return exactScores[lower];
  }

  let score = 0;

  // Dynamic future Gemini models
  const geminiVer = lower.match(/^gemini-(\d+)(?:\.(\d+))?/);
  if (geminiVer) {
    const major = parseInt(geminiVer[1], 10) || 0;
    const minor = parseInt(geminiVer[2] || '0', 10) || 0;
    score += 500 + major * 50 + minor * 5;
    if (lower.includes('flash-lite')) score += 45;
    else if (lower.includes('flash')) score += 55;
    else if (lower.includes('hydrogen')) score += 50;
  }

  // Dynamic future multimodal Gemma 4 / Gemma 3 models (separate free-only quota bucket)
  const gemmaVer = lower.match(/^gemma-(\d+)/);
  if (gemmaVer) {
    const major = parseInt(gemmaVer[1], 10) || 0;
    if (major >= 4) score += 860;
    else if (major === 3) score += 810;
    if (lower.includes('27b') || lower.includes('31b')) score += 15;
    else if (lower.includes('12b')) score += 10;
  }

  if (lower.includes('-exp')) score -= 25;
  if (lower.includes('preview')) score -= 10;
  if (/-\d{3,}$/.test(lower)) score -= 8;

  return score;
}

async function fetchActiveVisionModels(apiKey: string, forceRefresh = false): Promise<string[]> {
  const now = Date.now();
  if (
    !forceRefresh &&
    discoveredCache &&
    now - discoveredCache.fetchedAt < DISCOVERY_CACHE_TTL_MS &&
    discoveredCache.models.length > 0
  ) {
    return discoveredCache.models;
  }

  const controller = new AbortController();
  const timerId = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);

  try {
    const resp = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100',
      {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
        signal: controller.signal,
      }
    );

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} listing Gemini models`);
    }

    const data: any = await resp.json();
    const rawList: any[] = Array.isArray(data?.models) ? data.models : [];

    const candidates = rawList
      .filter((m) => {
        const methods: string[] = Array.isArray(m?.supportedGenerationMethods)
          ? m.supportedGenerationMethods
          : [];
        if (methods.length > 0 && !methods.includes('generateContent')) return false;
        const shortName = String(m?.name || '').replace(/^models\//, '').trim();
        const lower = shortName.toLowerCase();
        const isGeminiOrGemma =
          lower.startsWith('gemini-') ||
          lower.startsWith('gemma-4') ||
          lower.startsWith('gemma-3-');
        if (!isGeminiOrGemma) return false;
        if (EXCLUDED_MODEL_PATTERN.test(shortName)) return false;
        return true;
      })
      .map((m) => String(m.name).replace(/^models\//, '').trim());

    const uniqueSorted = Array.from(new Set(candidates)).sort(
      (a, b) => scoreDiscoveredModel(b) - scoreDiscoveredModel(a)
    );

    if (uniqueSorted.length > 0) {
      discoveredCache = { models: uniqueSorted, fetchedAt: now };
      return uniqueSorted;
    }
  } catch (err: any) {
    console.warn('[GeminiVision] Dynamic model discovery failed, using fallback:', err?.message || err);
  } finally {
    clearTimeout(timerId);
  }

  return discoveredCache?.models || [];
}

function buildOrderedCandidateList(discovered: string[]): string[] {
  const now = Date.now();
  const ordered: string[] = [];
  const seen = new Set<string>();

  const pushIfNew = (name: string | null | undefined) => {
    const clean = (name || '').trim().replace(/^models\//, '');
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    ordered.push(clean);
  };

  // 1. User-defined environment override (highest priority)
  for (const m of getEnvConfiguredModels()) pushIfNew(m);

  // 2. Last known healthy model (sticky fast path)
  if (lastHealthyModel && !isModelDead(lastHealthyModel, now) && !isModelRateLimited(lastHealthyModel, now)) {
    pushIfNew(lastHealthyModel);
  }

  // 3. Proven working model & Google rolling aliases first
  for (const m of STATIC_FALLBACK_MODELS.slice(0, 5)) pushIfNew(m);

  // 4. Dynamically discovered free-tier models from Google API
  for (const m of discovered) {
    if (!PAID_ONLY_PATTERN.test(m)) pushIfNew(m);
  }

  // 5. Remaining static fallback models (including Gemma 3 vision)
  for (const m of STATIC_FALLBACK_MODELS.slice(5)) pushIfNew(m);

  // 6. Paid-only models at the very end
  for (const m of discovered) {
    if (PAID_ONLY_PATTERN.test(m)) pushIfNew(m);
  }

  const alive = ordered.filter((m) => !isModelDead(m, now));
  const ready = alive.filter((m) => !isModelRateLimited(m, now));
  const cooling = alive.filter((m) => isModelRateLimited(m, now));

  return [...ready, ...cooling];
}

function extractJsonObject(rawText: string): any {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  const jsonSlice =
    firstBrace !== -1 && lastBrace > firstBrace
      ? cleaned.slice(firstBrace, lastBrace + 1)
      : cleaned;
  return JSON.parse(jsonSlice);
}

export class VisionAllModelsFailedError extends Error {
  public readonly kind: 'rate_limit' | 'auth' | 'timeout' | 'other';
  public readonly summary: string;

  constructor(message: string, kind: 'rate_limit' | 'auth' | 'timeout' | 'other', summary: string) {
    super(message);
    this.name = 'VisionAllModelsFailedError';
    this.kind = kind;
    this.summary = summary;
  }
}

export async function callResilientGeminiVisionJson(params: {
  apiKey: string;
  base64Data: string;
  mimeType: string;
  prompt: string;
  maxOutputTokens: number;
  timeoutMs: number;
  totalBudgetMs?: number;
  logPrefix: string;
}): Promise<{ parsed: any; modelUsed: string }> {
  const {
    apiKey,
    base64Data,
    mimeType,
    prompt,
    maxOutputTokens,
    timeoutMs,
    totalBudgetMs = 23000,
    logPrefix,
  } = params;

  const startedAt = Date.now();
  const apiKeys = getAvailableApiKeys(apiKey);
  const errorsSummary: string[] = [];
  let sawRateLimit = false;
  let sawInvalidKey = false;
  let sawTimeout = false;
  let lastErr: any = null;

  for (let keyIdx = 0; keyIdx < apiKeys.length; keyIdx++) {
    const currentKey = apiKeys[keyIdx];
    const ai = new GoogleGenAI({ apiKey: currentKey });
    const tried = new Set<string>();

    const tryCandidateBatch = async (candidates: string[], maxAttempts: number) => {
      let attempts = 0;

      for (const modelName of candidates) {
        if (tried.has(modelName)) continue;
        if (attempts >= maxAttempts) break;

        const remainingBudget = totalBudgetMs - (Date.now() - startedAt);
        if (remainingBudget < 2500) break;

        tried.add(modelName);
        attempts++;

        const effectiveTimeout = Math.min(timeoutMs, Math.max(2500, remainingBudget - 300));
        let timerId: ReturnType<typeof setTimeout> | null = null;

        try {
          // Gemma models reject responseMimeType: 'application/json' with 400 INVALID_ARGUMENT
          const config: Record<string, any> = {
            temperature: 0,
            maxOutputTokens,
          };
          if (!isGemmaModel(modelName)) {
            config.responseMimeType = 'application/json';
          }

          const generatePromise = ai.models.generateContent({
            model: modelName,
            contents: [
              {
                role: 'user',
                parts: [
                  { inlineData: { data: base64Data, mimeType } },
                  { text: prompt },
                ],
              },
            ],
            config,
          });

          const timeoutPromise = new Promise<never>((_, reject) => {
            timerId = setTimeout(
              () => reject(new Error(`Timeout no modelo ${modelName}`)),
              effectiveTimeout
            );
          });

          const response = await Promise.race([generatePromise, timeoutPromise]);
          const rawText = (response.text || '').trim();
          if (!rawText) throw new Error(`Resposta vazia do modelo ${modelName}`);

          const parsed = extractJsonObject(rawText);
          if (parsed && typeof parsed === 'object') {
            lastHealthyModel = modelName;
            return { parsed, modelUsed: modelName };
          }
          throw new Error(`JSON inválido retornado por ${modelName}`);
        } catch (err: any) {
          lastErr = err;
          const kind = classifyError(err);
          const now = Date.now();

          if (kind === 'invalid_key') {
            sawInvalidKey = true;
            errorsSummary.push(`${modelName}(key_invalid)`);
            break;
          } else if (kind === 'dead') {
            deadModelsUntil.set(modelName, now + DEAD_MODEL_TTL_MS);
            if (lastHealthyModel === modelName) lastHealthyModel = null;
            discoveredCache = null;
          } else if (kind === 'rate_limit') {
            sawRateLimit = true;
            rateLimitedUntil.set(modelName, now + RATE_LIMIT_COOLDOWN_MS);
            if (lastHealthyModel === modelName) lastHealthyModel = null;
          } else if (kind === 'timeout') {
            sawTimeout = true;
          }

          const shortCode =
            kind === 'rate_limit'
              ? '429'
              : kind === 'dead'
              ? '403/404'
              : kind === 'timeout'
              ? 'timeout'
              : 'err';
          errorsSummary.push(`${modelName}(${shortCode})`);
          console.warn(
            `${logPrefix} [key#${keyIdx + 1}] Model ${modelName} (${kind}) failed:`,
            String(err?.message || err).slice(0, 160)
          );
        } finally {
          if (timerId) clearTimeout(timerId);
        }
      }

      return null;
    };

    const initialDiscovered = await fetchActiveVisionModels(currentKey, false);
    const initialCandidates = buildOrderedCandidateList(initialDiscovered);
    const pass1Result = await tryCandidateBatch(initialCandidates, 8);
    if (pass1Result) return pass1Result;

    // Self-healing live catalog refresh if budget still allows (and key isn't invalid)
    if (!sawInvalidKey && totalBudgetMs - (Date.now() - startedAt) >= 4000) {
      const freshDiscovered = await fetchActiveVisionModels(currentKey, true);
      const freshCandidates = buildOrderedCandidateList(freshDiscovered);
      const pass2Result = await tryCandidateBatch(freshCandidates, 3);
      if (pass2Result) return pass2Result;
    }
  }

  const compactSummary = errorsSummary.slice(0, 6).join(', ');
  console.error(`${logPrefix} All vision models failed:`, errorsSummary.join(' | '));

  const finalKind = sawInvalidKey
    ? 'auth'
    : sawRateLimit
    ? 'rate_limit'
    : sawTimeout
    ? 'timeout'
    : 'other';

  throw new VisionAllModelsFailedError(
    String(lastErr?.message || 'Todos os modelos de visão falharam.'),
    finalKind,
    compactSummary
  );
}
