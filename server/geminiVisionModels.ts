import { GoogleGenAI } from '@google/genai';

const DISCOVERY_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEAD_MODEL_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const RATE_LIMIT_COOLDOWN_MS = 65 * 1000; // 65 seconds
const DISCOVERY_TIMEOUT_MS = 4000;

// Official rolling aliases + current active models as static safety net
const STATIC_FALLBACK_MODELS = [
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-4-hydrogen',
  'gemini-3.6-flash',
];

const EXCLUDED_MODEL_PATTERN =
  /(embedding|aqa|imagen|veo|tts|audio|live|robotics|computer-use|deep-research|gemma|nano|learnlm|vision-pro|gemini-1\.0|gemini-1\.5)/i;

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

function classifyError(err: any): 'dead' | 'rate_limit' | 'other' {
  const status = Number(err?.status || err?.code || 0);
  const msg = String(err?.message || err || '').toLowerCase();

  if (
    status === 404 ||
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

  return 'other';
}

function scoreDiscoveredModel(name: string): number {
  const lower = name.toLowerCase();
  let score = 0;

  // Rolling aliases are maintained by Google to always point to active models
  if (lower === 'gemini-flash-latest') return 950;
  if (lower === 'gemini-flash-lite-latest') return 940;

  // Prefer higher Gemini major.minor versions
  const verMatch = lower.match(/^gemini-(\d+)(?:\.(\d+))?/);
  if (verMatch) {
    const major = parseInt(verMatch[1], 10) || 0;
    const minor = parseInt(verMatch[2] || '0', 10) || 0;
    score += major * 100 + minor * 10;
  }

  // Prefer fast, high-quota Flash / Flash-Lite models for vision OCR
  if (lower.includes('flash-lite')) {
    score += 45;
  } else if (lower.includes('flash')) {
    score += 55;
  } else if (lower.includes('hydrogen')) {
    score += 40;
  } else if (lower.includes('pro')) {
    score += 15;
  }

  // Slightly prefer stable over preview/exp, and avoid dated snapshots if alias exists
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
        if (!shortName.toLowerCase().startsWith('gemini-')) return false;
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

  // 3. Dynamically discovered active models from Google API
  for (const m of discovered) pushIfNew(m);

  // 4. Static safety net
  for (const m of STATIC_FALLBACK_MODELS) pushIfNew(m);

  // Filter out models currently known as discontinued/dead
  const alive = ordered.filter((m) => !isModelDead(m, now));

  // Put non-rate-limited models first; keep rate-limited ones at the end just in case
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

export async function callResilientGeminiVisionJson(params: {
  apiKey: string;
  base64Data: string;
  mimeType: string;
  prompt: string;
  maxOutputTokens: number;
  timeoutMs: number;
  logPrefix: string;
}): Promise<{ parsed: any; modelUsed: string }> {
  const { apiKey, base64Data, mimeType, prompt, maxOutputTokens, timeoutMs, logPrefix } = params;
  const ai = new GoogleGenAI({ apiKey });

  const tried = new Set<string>();
  const errorsSummary: string[] = [];
  let lastErr: any = null;
  let didLiveRefresh = false;

  const tryCandidateBatch = async (candidates: string[], maxAttempts: number) => {
    let attempts = 0;

    for (const modelName of candidates) {
      if (tried.has(modelName)) continue;
      if (attempts >= maxAttempts) break;

      tried.add(modelName);
      attempts++;

      let timerId: ReturnType<typeof setTimeout> | null = null;
      try {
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
          config: {
            responseMimeType: 'application/json',
            temperature: 0,
            maxOutputTokens,
          },
        });

        const timeoutPromise = new Promise<never>((_, reject) => {
          timerId = setTimeout(
            () => reject(new Error(`Timeout no modelo ${modelName}`)),
            timeoutMs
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

        if (kind === 'dead') {
          deadModelsUntil.set(modelName, now + DEAD_MODEL_TTL_MS);
          if (lastHealthyModel === modelName) lastHealthyModel = null;
          // Invalidate discovery cache so newly released models are fetched
          discoveredCache = null;
        } else if (kind === 'rate_limit') {
          rateLimitedUntil.set(modelName, now + RATE_LIMIT_COOLDOWN_MS);
          if (lastHealthyModel === modelName) lastHealthyModel = null;
        }

        const reason = String(err?.message || err).slice(0, 140);
        errorsSummary.push(`${modelName}[${kind}]: ${reason}`);
        console.warn(`${logPrefix} Model ${modelName} (${kind}) failed:`, reason);
      } finally {
        if (timerId) clearTimeout(timerId);
      }
    }

    return null;
  };

  // Pass 1: Use cached/discovered active models
  const initialDiscovered = await fetchActiveVisionModels(apiKey, false);
  const initialCandidates = buildOrderedCandidateList(initialDiscovered);
  const pass1Result = await tryCandidateBatch(initialCandidates, 4);
  if (pass1Result) return pass1Result;

  // Pass 2 (Self-healing): Force-refresh live model catalog from Google API and try any unseen active models
  if (!didLiveRefresh) {
    didLiveRefresh = true;
    const freshDiscovered = await fetchActiveVisionModels(apiKey, true);
    const freshCandidates = buildOrderedCandidateList(freshDiscovered);
    const pass2Result = await tryCandidateBatch(freshCandidates, 2);
    if (pass2Result) return pass2Result;
  }

  console.error(`${logPrefix} All vision models failed:`, errorsSummary.join(' | '));
  throw lastErr || new Error('Todos os modelos de visão falharam.');
}
