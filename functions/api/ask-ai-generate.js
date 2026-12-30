// functions/api/ask-ai-generate.js
// Cloudflare Pages Function: POST /api/ask-ai-generate

const DEVA_DIGITS = '०१२३४५६७८९';
const MAX_BODY_BYTES = 8192;
const MAX_QUERY_LEN = 300;
const MAX_CONTEXT_LEN = 2800;

function parseAllowedOrigins(env) {
  return String(env?.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function isOriginAllowed(origin, env) {
  const allowed = parseAllowedOrigins(env);
  if (allowed.length === 0) return true;
  if (!origin) return false;
  return allowed.includes(origin);
}

function buildCorsHeaders(request, env) {
  const origin = String(request.headers.get('Origin') || '').trim().replace(/\/+$/, '');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
  };
  if (origin && isOriginAllowed(origin, env)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
  }
  return headers;
}

function jsonResponse(body, status, headers) {
  return new Response(JSON.stringify(body), { status, headers });
}

function devaToAsciiDigits(str) {
  return String(str).replace(/[०-९]/g, (ch) => String(DEVA_DIGITS.indexOf(ch)));
}

function normalizeQueryForHash(raw) {
  if (!raw) return '';
  let s = String(raw).normalize('NFC');
  s = s.replace(/[\u200B-\u200D\uFEFF]/g, '');
  s = devaToAsciiDigits(s);
  s = s.replace(/व/g, 'ब').replace(/[शष]/g, 'स');
  s = s.replace(/[ँंः़]/g, '');
  s = s.replace(/([a-zA-Z\u0900-\u0965\u0970-\u097F])(\d)/g, '$1 $2');
  s = s.toLowerCase();
  s = s.replace(/[^\u0900-\u097Fa-z0-9\s]/g, ' ');
  return s.replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_LEN);
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function verifyTurnstile(token, secret, remoteIp) {
  if (!secret) return { ok: true, skipped: true };
  if (!token) return { ok: false, error: 'Turnstile सुरक्षा प्रमाणीकरण पूरा भएन।' };

  const form = new URLSearchParams();
  form.set('secret', secret);
  form.set('response', token);
  if (remoteIp) form.set('remoteip', remoteIp);

  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    return { ok: false, error: 'सुरक्षा प्रमाणीकरण (Turnstile) असफल भयो। कृपया फेरि प्रयास गर्नुहोस्।' };
  }
  return { ok: true };
}

function buildGroundedPrompt(query, context) {
  return [
    'तपाईं नेपाली कानुनी दस्तावेज सहायक हुनुहुन्छ।',
    'तल दिइएको सन्दर्भ (PDF सारांश) को आधारमा मात्र सरल, स्पष्ट, र संक्षिप्त नेपालीमा जवाफ दिनुहोस्।',
    'सन्दर्भमा नभएको कुरा अनुमान नगर्नुहोस्; स्पष्ट नभए "उपलब्ध सन्दर्भमा यो विवरण भेटिएन" भन्नुहोस्।',
    'जवाफ ४–५ वाक्यभित्र राख्नुहोस् र मिल्दो ऐन/दफा/धारा/पृष्ठ उल्लेख गर्नुहोस्।',
    '',
    `प्रश्न: ${query}`,
    '',
    'सन्दर्भ:',
    context || '(सन्दर्भ उपलब्ध छैन)',
  ].join('\n');
}

async function callGeminiModel(model, apiKey, promptText) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 18000);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      signal: ctrl.signal,
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: promptText }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 512,
        },
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      throw new Error(`${model}: ${msg}`);
    }

    const answer = (data?.candidates?.[0]?.content?.parts || [])
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .join('')
      .trim();

    if (!answer) {
      throw new Error(`${model}: खाली जवाफ प्राप्त भयो।`);
    }
    return answer;
  } finally {
    clearTimeout(timer);
  }
}

export async function onRequestOptions({ request, env }) {
  return new Response(null, {
    status: 204,
    headers: buildCorsHeaders(request, env),
  });
}

export async function onRequestPost({ request, env }) {
  const headers = buildCorsHeaders(request, env);

  try {
    const origin = String(request.headers.get('Origin') || '').trim().replace(/\/+$/, '');
    if (origin && !isOriginAllowed(origin, env)) {
      return jsonResponse({ error: 'अनुमति नभएको Origin।' }, 403, headers);
    }

    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) {
      return jsonResponse({ error: 'अनुरोध साइज धेरै ठूलो छ।' }, 413, headers);
    }

    let body;
    try {
      body = JSON.parse(rawBody || '{}');
    } catch {
      return jsonResponse({ error: 'अमान्य JSON अनुरोध।' }, 400, headers);
    }

    const query = String(body?.query || '').trim().slice(0, MAX_QUERY_LEN);
    const context = String(body?.context || '').trim().slice(0, MAX_CONTEXT_LEN);
    const turnstileToken = String(body?.turnstileToken || '').trim();

    if (!query || query.length < 2) {
      return jsonResponse({ error: 'कृपया प्रश्न लेख्नुहोस्।' }, 400, headers);
    }

    const promptVersion = String(env?.PROMPT_VERSION || 'v1').trim();
    const canonicalHash = await sha256Hex(promptVersion + '\n' + normalizeQueryForHash(query));

    // Check D1 cache first before verifying Turnstile / calling Gemini (saves quota)
    if (env?.DB) {
      try {
        const cached = await env.DB.prepare(
          'SELECT answer, model_used FROM ai_cache WHERE query_hash = ? LIMIT 1'
        )
          .bind(canonicalHash)
          .first();
        if (cached && cached.answer) {
          return jsonResponse(
            {
              answer: String(cached.answer),
              modelUsed: cached.model_used ? String(cached.model_used) : 'cached',
              cached: true,
            },
            200,
            headers
          );
        }
      } catch {
        // Ignore transient D1 read error and continue to generation
      }
    }

    // Verify Turnstile on cache miss path
    const remoteIp = request.headers.get('CF-Connecting-IP') || '';
    const tsCheck = await verifyTurnstile(
      turnstileToken,
      String(env?.TURNSTILE_SECRET_KEY || '').trim(),
      remoteIp
    );
    if (!tsCheck.ok) {
      return jsonResponse({ error: tsCheck.error }, 403, headers);
    }

    const apiKey = String(env?.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return jsonResponse(
        { error: 'GEMINI_API_KEY Cloudflare Environment Variables मा सेट गरिएको छैन।' },
        500,
        headers
      );
    }

    const promptText = buildGroundedPrompt(query, context);
    const models = ['gemini-2.5-flash-lite', 'gemma-3-27b-it'];
    let answer = '';
    let modelUsed = '';
    let lastErr = '';

    for (const model of models) {
      try {
        answer = await callGeminiModel(model, apiKey, promptText);
        modelUsed = model;
        break;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }

    if (!answer) {
      return jsonResponse(
        { error: lastErr || 'AI सर्भरबाट जवाफ प्राप्त गर्न सकिएन।' },
        502,
        headers
      );
    }

    // Save result to D1 cache (non-blocking failure)
    if (env?.DB) {
      try {
        await env.DB.prepare(
          'INSERT OR REPLACE INTO ai_cache (query_hash, answer, model_used, prompt_version, created_at) VALUES (?, ?, ?, ?, ?)'
        )
          .bind(canonicalHash, answer, modelUsed, promptVersion, Date.now())
          .run();
      } catch {
        // Ignore D1 write failure so user still gets the answer
      }
    }

    return jsonResponse({ answer, modelUsed, cached: false }, 200, headers);
  } catch (err) {
    return jsonResponse(
      { error: err instanceof Error ? err.message : 'आन्तरिक सर्भर त्रुटि।' },
      500,
      headers
    );
  }
}
