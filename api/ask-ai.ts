import {
  ASK_AI_PROMPT_VERSION,
  buildAskAiCacheKey,
  generateGroundedSimpleAnswer,
  getCachedSimpleAnswer,
  type AskAiSourceItem,
} from '../src/services/askAiCacheService.js';
import { GeminiServiceError } from '../src/services/geminiKeyPool.js';

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_GENERATES_PER_IP = 8;
const ipHits = new Map<string, number[]>();

function isAllowedOrigin(origin: string): boolean {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    const host = u.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === 'merodafa.pages.dev' ||
      host.endsWith('.merodafa.pages.dev') ||
      host === 'merodafa.vercel.app' ||
      host.endsWith('.vercel.app') ||
      host.endsWith('.run.app')
    );
  } catch {
    return false;
  }
}

function applyCors(req: any, res: any): boolean {
  const origin = String(req?.headers?.origin || '').trim();
  if (origin) {
    if (!isAllowedOrigin(origin)) {
      return false;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  return true;
}

function getClientIp(req: any): string {
  const fwd = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(req?.socket?.remoteAddress || 'unknown');
}

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const prev = (ipHits.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  if (prev.length >= RATE_MAX_GENERATES_PER_IP) {
    ipHits.set(ip, prev);
    return false;
  }
  prev.push(now);
  ipHits.set(ip, prev);
  if (ipHits.size > 500) {
    for (const [k, arr] of ipHits.entries()) {
      if (arr.every(t => now - t >= RATE_WINDOW_MS)) ipHits.delete(k);
    }
  }
  return true;
}

async function readJsonBodySafe(req: any, maxBytes = 64 * 1024): Promise<Record<string, any>> {
  if (req?.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body as Record<string, any>;
  }
  if (typeof req?.body === 'string' && req.body.trim()) {
    return JSON.parse(req.body);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Request payload too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function sanitizeSourceItems(rawItems: any): AskAiSourceItem[] {
  if (!Array.isArray(rawItems)) return [];
  return rawItems
    .slice(0, 5)
    .map((it: any) => ({
      pdfName: String(it?.pdfName || it?.cleanPdfTitle || '').trim().slice(0, 140),
      sectionCitation: String(it?.sectionCitation || '').trim().slice(0, 60),
      sectionTitle: String(it?.sectionTitle || '').trim().slice(0, 120),
      page: String(it?.page || '').trim().slice(0, 16),
      summary: String(it?.summary || it?.conciseSummary || '').trim().slice(0, 900),
    }))
    .filter(it => it.summary || it.sectionTitle);
}

export default async function handler(req: any, res: any) {
  const originAllowed = applyCors(req, res);
  if (!originAllowed) {
    return res.status(403).json({ success: false, hit: false, error: 'Origin not allowed' });
  }

  const method = String(req?.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') {
    return res.status(204).end();
  }

  const rawSub = String(req?.query?.__sub || '').toLowerCase().trim();
  const reqUrl = String(req?.url || '');
  const isCacheRoute = rawSub === 'cache' || reqUrl.includes('/ask-ai-cache') || method === 'GET';
  const isGenerateRoute = rawSub === 'generate' || reqUrl.includes('/ask-ai-generate');

  try {
    // 1. Cache lookup (GET /api/ask-ai-cache?q=...&key=... or POST /api/ask-ai?__sub=cache)
    if (isCacheRoute && !isGenerateRoute) {
      res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300');
      const body: Record<string, any> =
        method === 'POST' ? await readJsonBodySafe(req).catch(() => ({})) : {};
      const query = String(req?.query?.q || req?.query?.query || body?.query || '').trim();
      const explicitKey = String(req?.query?.key || body?.cacheKey || '').trim();
      const promptVersion = String(
        req?.query?.v || body?.promptVersion || process.env.PROMPT_VERSION || ASK_AI_PROMPT_VERSION
      ).trim();

      if (!query && !explicitKey) {
        return res.status(200).json({ hit: false, answer: null });
      }

      const cached = await getCachedSimpleAnswer({
        cacheKey: explicitKey || undefined,
        query: query || undefined,
        promptVersion,
      });

      if (!cached) {
        return res.status(200).json({ hit: false, answer: null });
      }

      return res.status(200).json({
        hit: true,
        cached: true,
        cacheTier: cached.cacheTier || 'memory',
        cacheKey: cached.cacheKey,
        query: cached.query,
        answer: cached.answer,
        model: cached.model,
        citations: cached.citations,
        hitCount: cached.hitCount,
        createdAt: cached.createdAt,
      });
    }

    // 2. Cache-first generate (POST /api/ask-ai-generate)
    if (method !== 'POST') {
      return res.status(405).json({ success: false, error: 'Method Not Allowed' });
    }

    res.setHeader('Cache-Control', 'no-store');
    const body = await readJsonBodySafe(req);
    const query = String(body?.query || body?.q || '').trim().slice(0, 320);
    const items = sanitizeSourceItems(body?.items || body?.sources);
    const totalMatchedProvisionsCount = Math.max(
      items.length,
      Number(body?.totalMatchedProvisionsCount) || 0
    );
    const promptVersion = String(
      body?.promptVersion || process.env.PROMPT_VERSION || ASK_AI_PROMPT_VERSION
    ).trim();

    if (!query) {
      return res.status(400).json({ success: false, error: 'प्रश्न खाली छ।' });
    }

    const cacheKey = buildAskAiCacheKey({ query, promptVersion, items });
    const existing = await getCachedSimpleAnswer({ cacheKey, query, promptVersion });
    if (existing) {
      return res.status(200).json({
        success: true,
        hit: true,
        cached: true,
        cacheTier: existing.cacheTier || 'memory',
        cacheKey: existing.cacheKey,
        query: existing.query,
        answer: existing.answer,
        model: existing.model,
        citations: existing.citations,
        hitCount: existing.hitCount,
        createdAt: existing.createdAt,
      });
    }

    if (items.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'सारांश सहितका दफा/नियम पठाइएको छैन।',
      });
    }

    const clientIp = getClientIp(req);
    if (!checkRateLimit(clientIp)) {
      return res.status(429).json({
        success: false,
        error: 'धेरै अनुरोधहरू एकैपटक आए। कृपया १ मिनेटपछि पुनः प्रयास गर्नुहोस्।',
      });
    }

    const { entry, persistedToTurso } = await generateGroundedSimpleAnswer({
      query,
      items,
      totalMatchedProvisionsCount,
      promptVersion,
    });

    return res.status(200).json({
      success: true,
      hit: false,
      cached: false,
      persistedToTurso,
      cacheKey: entry.cacheKey,
      query: entry.query,
      answer: entry.answer,
      model: entry.model,
      citations: entry.citations,
      hitCount: entry.hitCount,
      createdAt: entry.createdAt,
    });
  } catch (err: any) {
    const status = err instanceof GeminiServiceError ? err.status : 500;
    return res.status(status).json({
      success: false,
      hit: false,
      error: err?.message || 'सरल AI उत्तर तयार गर्न सकिएन।',
    });
  }
}
