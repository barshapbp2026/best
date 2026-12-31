import crypto from 'node:crypto';
import { ThinkingLevel } from '@google/genai';
import {
  GeminiServiceError,
  getGeminiKeysCount,
  runWithGeminiKeyFailover,
} from './geminiKeyPool.js';
import { getOptionalTursoClient } from './tursoGitHubStore.js';

export const ASK_AI_PROMPT_VERSION = 'simple-v1';

// Ordered from fastest/cheapest free-tier friendly to stronger fallback
const MODEL_CANDIDATES: Array<{ model: string; thinkingLevel: ThinkingLevel }> = [
  { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
  { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
];

export interface AskAiSourceItem {
  pdfName: string;
  sectionCitation: string;
  sectionTitle?: string;
  page?: string;
  summary: string;
}

export interface AskAiCachedAnswer {
  cacheKey: string;
  query: string;
  answer: string;
  model: string;
  promptVersion: string;
  citations: string[];
  createdAt: string;
  hitCount: number;
  cacheTier?: 'memory' | 'turso';
}

const MAX_MEMORY_CACHE = 400;
const MEMORY_CACHE = new Map<string, AskAiCachedAnswer>();
let tursoCacheTableReady = false;

function normalizeQueryForKey(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[।,.;:!?()[\]{}'"`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildAskAiCacheKey(params: {
  query: string;
  promptVersion?: string;
  items?: AskAiSourceItem[];
}): string {
  const normQ = normalizeQueryForKey(params.query);
  const pv = String(params.promptVersion || process.env.PROMPT_VERSION || ASK_AI_PROMPT_VERSION).trim();
  const citeSig = Array.isArray(params.items)
    ? params.items
        .slice(0, 5)
        .map(it => `${it.pdfName}::${it.sectionCitation}`)
        .sort()
        .join('|')
    : '';
  const digest = crypto
    .createHash('sha256')
    .update(`${pv}\n${normQ}\n${citeSig}`)
    .digest('hex')
    .slice(0, 32);
  return `${pv}_${digest}`;
}

export function buildSimpleQueryOnlyCacheKey(query: string, promptVersion?: string): string {
  const normQ = normalizeQueryForKey(query);
  const pv = String(promptVersion || process.env.PROMPT_VERSION || ASK_AI_PROMPT_VERSION).trim();
  const digest = crypto
    .createHash('sha256')
    .update(`${pv}\n${normQ}`)
    .digest('hex')
    .slice(0, 32);
  return `${pv}_q_${digest}`;
}

function setMemoryCache(entry: AskAiCachedAnswer): void {
  if (MEMORY_CACHE.has(entry.cacheKey)) {
    MEMORY_CACHE.delete(entry.cacheKey);
  }
  MEMORY_CACHE.set(entry.cacheKey, entry);
  while (MEMORY_CACHE.size > MAX_MEMORY_CACHE) {
    const oldestKey = MEMORY_CACHE.keys().next().value;
    if (oldestKey) MEMORY_CACHE.delete(oldestKey);
    else break;
  }
}

async function ensureTursoCacheTable() {
  const client = await getOptionalTursoClient();
  if (!client) return null;
  if (!tursoCacheTableReady) {
    try {
      await client.execute(`
        CREATE TABLE IF NOT EXISTS ai_answer_cache (
          cache_key TEXT PRIMARY KEY NOT NULL,
          query_norm TEXT NOT NULL DEFAULT '',
          query_text TEXT NOT NULL DEFAULT '',
          prompt_version TEXT NOT NULL DEFAULT 'simple-v1',
          answer_text TEXT NOT NULL,
          model_used TEXT NOT NULL DEFAULT '',
          citations_json TEXT NOT NULL DEFAULT '[]',
          hit_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        )
      `);
      await client.execute(
        `CREATE INDEX IF NOT EXISTS idx_ai_answer_cache_query ON ai_answer_cache(query_norm, prompt_version)`
      );
      tursoCacheTableReady = true;
    } catch {
      return null;
    }
  }
  return client;
}

export async function getCachedSimpleAnswer(params: {
  cacheKey?: string;
  query?: string;
  promptVersion?: string;
}): Promise<AskAiCachedAnswer | null> {
  const pv = String(params.promptVersion || process.env.PROMPT_VERSION || ASK_AI_PROMPT_VERSION).trim();
  const keysToCheck: string[] = [];
  if (params.cacheKey && params.cacheKey.trim()) {
    keysToCheck.push(params.cacheKey.trim());
  }
  const normQ = params.query ? normalizeQueryForKey(params.query) : '';
  if (normQ) {
    keysToCheck.push(buildSimpleQueryOnlyCacheKey(normQ, pv));
  }

  for (const k of keysToCheck) {
    const mem = MEMORY_CACHE.get(k);
    if (mem && mem.answer) {
      mem.hitCount += 1;
      return { ...mem, cacheTier: 'memory' };
    }
  }

  const client = await ensureTursoCacheTable();
  if (!client) return null;

  try {
    let row: any = null;
    for (const k of keysToCheck) {
      const res = await client.execute({
        sql: `SELECT cache_key, query_text, prompt_version, answer_text, model_used, citations_json, hit_count, created_at
              FROM ai_answer_cache WHERE cache_key = ? LIMIT 1`,
        args: [k],
      });
      if (res.rows && res.rows.length > 0) {
        row = res.rows[0];
        break;
      }
    }

    if (!row && normQ) {
      const res = await client.execute({
        sql: `SELECT cache_key, query_text, prompt_version, answer_text, model_used, citations_json, hit_count, created_at
              FROM ai_answer_cache
              WHERE query_norm = ? AND prompt_version = ?
              ORDER BY hit_count DESC, created_at DESC
              LIMIT 1`,
        args: [normQ, pv],
      });
      if (res.rows && res.rows.length > 0) {
        row = res.rows[0];
      }
    }

    if (!row || !row.answer_text) return null;

    let citations: string[] = [];
    try {
      const parsed = JSON.parse(String(row.citations_json || '[]'));
      if (Array.isArray(parsed)) citations = parsed.map(x => String(x || '')).filter(Boolean);
    } catch {
      citations = [];
    }

    const hitCount = (Number(row.hit_count) || 0) + 1;
    const entry: AskAiCachedAnswer = {
      cacheKey: String(row.cache_key),
      query: String(row.query_text || params.query || ''),
      answer: String(row.answer_text),
      model: String(row.model_used || 'cached'),
      promptVersion: String(row.prompt_version || pv),
      citations,
      createdAt: String(row.created_at || new Date().toISOString()),
      hitCount,
      cacheTier: 'turso',
    };

    // Keep memory warm for instant repeat reads
    setMemoryCache(entry);
    if (normQ) {
      setMemoryCache({ ...entry, cacheKey: buildSimpleQueryOnlyCacheKey(normQ, pv) });
    }

    // Increment hit count asynchronously (non-blocking)
    client
      .execute({
        sql: `UPDATE ai_answer_cache SET hit_count = hit_count + 1 WHERE cache_key = ?`,
        args: [entry.cacheKey],
      })
      .catch(() => {});

    return entry;
  } catch {
    return null;
  }
}

export async function saveCachedSimpleAnswer(entry: AskAiCachedAnswer): Promise<boolean> {
  const normQ = normalizeQueryForKey(entry.query);
  setMemoryCache(entry);
  if (normQ) {
    setMemoryCache({ ...entry, cacheKey: buildSimpleQueryOnlyCacheKey(normQ, entry.promptVersion) });
  }

  const client = await ensureTursoCacheTable();
  if (!client) return false;

  try {
    await client.execute({
      sql: `INSERT OR REPLACE INTO ai_answer_cache
            (cache_key, query_norm, query_text, prompt_version, answer_text, model_used, citations_json, hit_count, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        entry.cacheKey,
        normQ,
        entry.query.slice(0, 400),
        entry.promptVersion,
        entry.answer,
        entry.model,
        JSON.stringify(entry.citations.slice(0, 8)),
        entry.hitCount || 1,
        entry.createdAt,
      ],
    });
    return true;
  } catch {
    return false;
  }
}

function toDevaCount(n: number): string {
  const digits = ['०', '१', '२', '३', '४', '५', '६', '७', '८', '९'];
  return String(n).replace(/\d/g, d => digits[Number(d)] ?? d);
}

export async function generateGroundedSimpleAnswer(params: {
  query: string;
  items: AskAiSourceItem[];
  totalMatchedProvisionsCount?: number;
  promptVersion?: string;
}): Promise<{
  entry: AskAiCachedAnswer;
  persistedToTurso: boolean;
}> {
  const cleanQ = String(params.query || '').trim().slice(0, 320);
  const items = (Array.isArray(params.items) ? params.items : [])
    .filter(it => it && (it.summary || it.sectionTitle))
    .slice(0, 5)
    .map(it => ({
      pdfName: String(it.pdfName || '').replace(/\.pdf$/i, '').trim().slice(0, 140),
      sectionCitation: String(it.sectionCitation || '').trim().slice(0, 60),
      sectionTitle: String(it.sectionTitle || '').trim().slice(0, 120),
      page: String(it.page || '').trim().slice(0, 16),
      summary: String(it.summary || '').trim().slice(0, 900),
    }));

  if (!cleanQ) {
    throw new GeminiServiceError(400, 'कृपया पहिले प्रश्न वा विषय लेख्नुहोस्।');
  }
  if (items.length === 0) {
    throw new GeminiServiceError(400, 'AI सरल व्याख्याका लागि मिल्दो दफा/सारांश फेला परेन।');
  }

  const pv = String(params.promptVersion || process.env.PROMPT_VERSION || ASK_AI_PROMPT_VERSION).trim();
  const cacheKey = buildAskAiCacheKey({ query: cleanQ, promptVersion: pv, items });
  const totalCount = Math.max(items.length, Number(params.totalMatchedProvisionsCount) || 0);
  const citations = items.map(it =>
    [it.pdfName, it.sectionCitation, it.page ? `पृ. ${it.page}` : ''].filter(Boolean).join(' · ')
  );

  if (getGeminiKeysCount() === 0) {
    throw new GeminiServiceError(
      503,
      'सर्भरमा GEMINI_API_KEYS वा GEMINI_API_KEY_1..10 सेट गरिएको छैन। कृपया Vercel Environment Variables वा Settings > Secrets मा राख्नुहोस्।'
    );
  }

  const contextBlock = items
    .map(
      (it, idx) =>
        `[${idx + 1}] स्रोत: ${it.pdfName} | ${it.sectionCitation}${
          it.sectionTitle ? ` — ${it.sectionTitle}` : ''
        }${it.page ? ` (पृ. ${it.page})` : ''}\nसारांश: ${it.summary}`
    )
    .join('\n\n');

  const prompt = `प्रयोगकर्ताको प्रश्न: "${cleanQ}"
कुल मिल्दो मुख्य दफा/नियम संख्या: ${toDevaCount(totalCount)}

=== तल दिइएको स्थानीय कानुनी सारांश (यही मात्र प्रयोग गर्नुहोस्) ===
${contextBlock}

अनिवार्य निर्देशनहरू:
१. केवल माथि दिइएको सारांश र दफा/नियमकै आधारमा सरल, स्पष्ट र सामान्य नेपालीले बुझ्ने भाषामा उत्तर दिनुहोस्। बाहिरको अनुमान वा नदिएको दफा कदापि नथप्नुहोस्।
२. पहिलो लाइन ठ्याक्कै यसरी सुरु गर्नुहोस्:
"यो विषयमा जम्मा ${toDevaCount(totalCount)} वटा मुख्य दफा/नियममा व्यवस्था छ:" (यदि १ मात्र छ भने "यो विषयको व्यवस्था तलको १ मुख्य दफा/नियममा छ:")।
३. त्यसपछि सबैभन्दा सटीक उत्तर १–२ छोटो वाक्यमा लेख्नुहोस् (जस्तै कहाँ/कसले/के हुन्छ)।
४. त्यसपछि मुख्य दफा/नियम अनुसार छोटा बुँदा (• स्रोत नाम, दफा/नियम — सरल अर्थ) दिनुहोस्।
५. अनावश्यक भूमिका वा धेरै लामो लेखोट नराख्नुहोस् (जम्मा करिब १००–२०० शब्द मात्र)।`;

  let lastErr: any = null;
  let answerText = '';
  let modelUsed = '';

  for (const cand of MODEL_CANDIDATES) {
    try {
      const text = await runWithGeminiKeyFailover(
        async ai => {
          const res = await ai.models.generateContent({
            model: cand.model,
            contents: prompt,
            config: {
              systemInstruction:
                'तपाईं नेपाली कानुनलाई सरल, छोटो र सटीक नेपालीमा बुझाउने सहायक हुनुहुन्छ। दिइएका सारांशबाहिरको कुनै जानकारी नथप्नुहोस्।',
              thinkingConfig: { thinkingLevel: cand.thinkingLevel },
              temperature: 0.2,
              maxOutputTokens: 700,
            },
          });
          const out = String(res.text || '').trim();
          if (!out) {
            throw new GeminiServiceError(502, 'AI बाट खाली उत्तर आयो।');
          }
          return out;
        },
        cand.model,
        { timeoutMs: 12_000, budgetMs: 26_000, maxAttempts: 5 }
      );
      answerText = text;
      modelUsed = cand.model;
      break;
    } catch (err: any) {
      lastErr = err;
    }
  }

  if (!answerText) {
    if (lastErr instanceof GeminiServiceError) throw lastErr;
    throw new GeminiServiceError(
      500,
      lastErr?.message || 'AI सरल उत्तर तयार गर्न सकिएन। कृपया केही समयपछि पुनः प्रयास गर्नुहोस्।'
    );
  }

  const entry: AskAiCachedAnswer = {
    cacheKey,
    query: cleanQ,
    answer: answerText,
    model: modelUsed,
    promptVersion: pv,
    citations,
    createdAt: new Date().toISOString(),
    hitCount: 1,
  };

  const persistedToTurso = await saveCachedSimpleAnswer(entry);
  return { entry, persistedToTurso };
}
