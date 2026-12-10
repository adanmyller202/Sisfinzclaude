import express from 'express';
import { GoogleGenAI } from '@google/genai';

export interface ScannedReceiptResult {
  type: 'expense' | 'bill';
  amount: number;
  name: string;
  category: string;
  date: string;
}

// Active Gemini Vision models (each with its own quota bucket for automatic 429 fallback)
const VISION_MODELS_FALLBACK = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-4-hydrogen',
  'gemini-3.6-flash',
];

function getTodayYYYYMMDD(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseAmountValue(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw * 100) / 100;
  }
  if (typeof raw !== 'string') return 0;
  let s = raw.replace(/[^\d.,-]/g, '').trim();
  if (!s) return 0;

  // Handle "12.450,50" (AR/BR format) vs "12,450.50" (US format)
  const hasComma = s.includes(',');
  const hasDot = s.includes('.');
  if (hasComma && hasDot) {
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (hasComma) {
    const parts = s.split(',');
    if (parts.length === 2 && parts[1].length <= 2) {
      s = s.replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (hasDot) {
    const parts = s.split('.');
    if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3)) {
      s = s.replace(/\./g, '');
    }
  }

  const num = Number(s);
  return Number.isFinite(num) && num > 0 ? Math.round(num * 100) / 100 : 0;
}

function normalizeDateYYYYMMDD(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const dmy = trimmed.match(/^(\d{2})[/-](\d{2})[/-](\d{2,4})$/);
  if (dmy) {
    const year = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    return `${year}-${dmy[2]}-${dmy[1]}`;
  }
  return fallback;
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

// Simple per-IP rate limiter for schedule image parsing (max 15 requests / 60s)
const scheduleRateMap = new Map<string, number[]>();
function checkScheduleRateLimit(key: string): boolean {
  const now = Date.now();
  const windowMs = 60_000;
  const recent = (scheduleRateMap.get(key) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= 15) {
    scheduleRateMap.set(key, recent);
    return false;
  }
  recent.push(now);
  scheduleRateMap.set(key, recent);
  return true;
}

async function callGeminiVisionJson(params: {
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
  let lastErr: any = null;
  const errorsSummary: string[] = [];

  for (const modelName of VISION_MODELS_FALLBACK) {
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
        return { parsed, modelUsed: modelName };
      }
      throw new Error(`JSON inválido retornado por ${modelName}`);
    } catch (err: any) {
      lastErr = err;
      const reason = String(err?.message || err).slice(0, 140);
      errorsSummary.push(`${modelName}: ${reason}`);
      console.warn(`${logPrefix} Model ${modelName} failed:`, reason);
    } finally {
      if (timerId) clearTimeout(timerId);
    }
  }

  console.error(`${logPrefix} All vision models failed:`, errorsSummary.join(' | '));
  throw lastErr || new Error('Todos os modelos de visão falharam.');
}

export function mountReceiptScanRoutes(app: express.Express) {
  // Mounted early (before legacy server.ts route) with current active Gemini Vision models.
  // Zero image storage: processed strictly in memory.
  app.post('/api/work/parse-schedule', async (req, res) => {
    try {
      const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim();
      const { imageBase64, mimeType, employeeName } = req.body || {};

      if (!geminiApiKey) {
        return res.status(503).json({ error: 'Chave de IA indisponível no servidor.' });
      }
      if (typeof imageBase64 !== 'string' || !imageBase64.trim()) {
        return res.status(400).json({ error: 'Imagem não fornecida.' });
      }
      if (imageBase64.length > 12 * 1024 * 1024) {
        return res.status(413).json({ error: 'Imagem muito grande. Envie uma imagem menor.' });
      }

      const allowedMimeTypes = ['image/jpeg', 'image/png', 'image/webp'];
      const safeMimeType =
        typeof mimeType === 'string' && allowedMimeTypes.includes(mimeType)
          ? mimeType
          : 'image/jpeg';

      const cleanBase64 = imageBase64
        .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
        .replace(/\s+/g, '');

      if (!cleanBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64)) {
        return res.status(400).json({ error: 'Formato de imagem inválido.' });
      }

      const clientIp =
        (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
        req.socket.remoteAddress ||
        'unknown';
      if (!checkScheduleRateLimit(`work_schedule_ip:${clientIp}`)) {
        return res.status(429).json({ error: 'Muitas imagens analisadas. Aguarde um minuto.' });
      }

      const cleanEmployeeName =
        typeof employeeName === 'string' && employeeName.trim()
          ? employeeName.trim().slice(0, 120)
          : '';

      const prompt = `Leia esta imagem de cronograma semanal de trabalho${
        cleanEmployeeName ? ` exclusivamente para a linha do funcionário "${cleanEmployeeName}"` : ''
      } e retorne APENAS um JSON válido no formato:
{"schedule":{"mon":{"isOff":false,"startTime":"12:00","endTime":"15:00","isSplitShift":true,"splitStartTime":"20:30","splitEndTime":"01:00"},"tue":{"isOff":false,"startTime":"19:30","endTime":"01:30","isSplitShift":false},"wed":{"isOff":true,"startTime":"18:00","endTime":"02:00","isSplitShift":false},"thu":{"isOff":false,"startTime":"19:30","endTime":"01:30","isSplitShift":false},"fri":{"isOff":false,"startTime":"19:00","endTime":"01:30","isSplitShift":false},"sat":{"isOff":false,"startTime":"13:00","endTime":"16:00","isSplitShift":true,"splitStartTime":"20:30","splitEndTime":"01:30"},"sun":{"isOff":false,"startTime":"12:00","endTime":"15:00","isSplitShift":true,"splitStartTime":"20:30","splitEndTime":"01:30"}}}

REGRAS OBRIGATÓRIAS:
1. Use formato 24h HH:mm (ex.: "12:00", "01:30").
2. Se o dia for "DESCANSO", "FRANCO", "FOLGA", "LIBRE", "VACACIONES" ou "LICENCIA", marque "isOff": true e "isSplitShift": false.
3. TURNO CORTADO (dois intervalos na mesma célula separados por "+" ou "/", ex.: "12:00 a 15:00 + 20:30 a 01:00hs"):
   - "startTime" = início do 1º turno ("12:00")
   - "endTime" = FIM DO 1º TURNO ("15:00") — NUNCA coloque o horário final do 2º turno em "endTime"!
   - "isSplitShift" = true
   - "splitStartTime" = início do 2º turno ("20:30")
   - "splitEndTime" = fim do 2º turno ("01:00")
4. Se o dia tiver apenas um turno (ex.: "19:30 a 01:30hs"), marque "isSplitShift": false e não inclua splitStartTime/splitEndTime.`;

      const { parsed } = await callGeminiVisionJson({
        apiKey: geminiApiKey,
        base64Data: cleanBase64,
        mimeType: safeMimeType,
        prompt,
        maxOutputTokens: 2048,
        timeoutMs: 12000,
        logPrefix: '[LaborSchedule]',
      });

      const scheduleObj = parsed?.schedule || (parsed?.mon ? parsed : null);
      if (!scheduleObj || typeof scheduleObj !== 'object') {
        return res
          .status(422)
          .json({ error: 'Não foi possível identificar os dias da semana na imagem.' });
      }

      return res.json({ schedule: scheduleObj });
    } catch (err: any) {
      console.error('[Labor] Schedule image parse failed:', err);
      const msg = String(err?.message || '');
      if (msg.includes('429') || /quota|rate/i.test(msg)) {
        return res.status(429).json({
          error: 'Limite de uso da chave de IA atingido no momento. Aguarde 1 minuto ou verifique a cota da sua GEMINI_API_KEY no Google AI Studio.',
        });
      }
      if (/timeout/i.test(msg)) {
        return res.status(504).json({
          error: 'A leitura demorou mais que o esperado. Tente novamente ou recorte só a tabela.',
        });
      }
      return res.status(500).json({ error: 'Erro ao analisar a imagem do cronograma.' });
    }
  });

  app.post('/api/receipts/scan', async (req, res) => {
    try {
      const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim();
      if (!geminiApiKey) {
        return res.status(500).json({ error: 'GEMINI_API_KEY não configurada no servidor.' });
      }

      const imageDataUrl = String(req.body?.imageDataUrl || '').trim();
      const match = imageDataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (!match) {
        return res.status(400).json({ error: 'Imagem inválida para leitura do ticket.' });
      }

      const safeMimeType = match[1];
      const cleanBase64 = match[2].replace(/\s+/g, '');
      if (cleanBase64.length > 10 * 1024 * 1024) {
        return res.status(413).json({ error: 'Imagem muito grande. Tente aproximar do valor total.' });
      }

      const rawCategories = Array.isArray(req.body?.categories) ? req.body.categories : [];
      const categories: string[] = rawCategories
        .map((c: unknown) => String(c || '').trim())
        .filter(Boolean)
        .slice(0, 40);

      const language = req.body?.language === 'es' ? 'es' : 'pt';
      const todayStr =
        typeof req.body?.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.today)
          ? req.body.today
          : getTodayYYYYMMDD();

      const categoryPromptLine =
        categories.length > 0
          ? `Escolha a melhor categoria EXATAMENTE desta lista: [${categories.join(', ')}].`
          : `Sugira uma categoria curta (ex: Alimentação, Supermercado, Farmácia, Serviços, Transporte, Outros).`;

      const prompt =
        language === 'es'
          ? `Lee rápido este ticket, recibo o factura y devuelve SOLO un JSON válido:
{"type":"expense","amount":12450.5,"name":"Supermercado Coto","category":"Alimentación","date":"${todayStr}"}
Reglas:
- "amount": número decimal positivo con el TOTAL pagado o a pagar. Ignora subtotales, vuelto o ítems sueltos.
- "type": usa "bill" si es una factura de servicio con vencimiento (luz, agua, gas, internet, alquiler, tarjeta); si es compra común (supermercado, tienda, farmacia, restaurante), usa "expense".
- "name": descripción corta y automática del comercio o tipo de gasto (máx 40 caracteres, ej: "Supermercado Coto", "Farmacia", "Factura de Luz").
- "category": ${categoryPromptLine}
- "date": fecha del ticket o vencimiento en formato YYYY-MM-DD. Si no se lee, usa "${todayStr}".`
          : `Leia rapidamente este ticket, cupom fiscal ou fatura e retorne APENAS um JSON válido:
{"type":"expense","amount":12450.5,"name":"Supermercado Coto","category":"Alimentação","date":"${todayStr}"}
Regras:
- "amount": número decimal positivo com o VALOR TOTAL gasto ou a pagar. Ignore subtotais, troco/vuelto ou itens individuais.
- "type": use "bill" se for conta/fatura com vencimento (luz, água, gás, internet, aluguel, boleto, cartão); se for compra comum (supermercado, loja, farmácia, padaria, restaurante), use "expense".
- "name": descrição curta e automática do local ou tipo de gasto (máx 40 caracteres, ex: "Supermercado Coto", "Farmácia", "Conta de Luz").
- "category": ${categoryPromptLine}
- "date": data do ticket ou vencimento no formato YYYY-MM-DD. Se não estiver legível, use "${todayStr}".`;

      const { parsed } = await callGeminiVisionJson({
        apiKey: geminiApiKey,
        base64Data: cleanBase64,
        mimeType: safeMimeType,
        prompt,
        maxOutputTokens: 1024,
        timeoutMs: 12000,
        logPrefix: '[ReceiptScan]',
      });

      const amount = parseAmountValue(parsed?.amount);
      const type: 'expense' | 'bill' = parsed?.type === 'bill' ? 'bill' : 'expense';
      const rawName = String(parsed?.name || '').trim().slice(0, 48);
      const name =
        rawName ||
        (type === 'bill'
          ? language === 'es'
            ? 'Factura escaneada'
            : 'Fatura escaneada'
          : language === 'es'
          ? 'Compra escaneada'
          : 'Compra escaneada');

      const rawCategory = String(parsed?.category || '').trim();
      let category = rawCategory || 'Outros';
      if (categories.length > 0) {
        const exact = categories.find((c) => c.toLowerCase() === rawCategory.toLowerCase());
        const partial =
          exact ||
          categories.find(
            (c) =>
              rawCategory &&
              (c.toLowerCase().includes(rawCategory.toLowerCase()) ||
                rawCategory.toLowerCase().includes(c.toLowerCase()))
          );
        category = partial || categories[0];
      }

      const date = normalizeDateYYYYMMDD(parsed?.date, todayStr);

      const result: ScannedReceiptResult = {
        type,
        amount,
        name,
        category,
        date,
      };

      return res.json(result);
    } catch (err: any) {
      console.error('[ReceiptScan] Failed to parse ticket:', err);
      return res.status(500).json({
        error: err?.message || 'Não foi possível ler o ticket. Tente tirar outra foto focando no total.',
      });
    }
  });
}
