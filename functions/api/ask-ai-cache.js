// functions/api/ask-ai-cache.js
// Cloudflare Pages Function: GET /api/ask-ai-cache?h=<sha256>

function parseAllowedOrigins(env) {
  return String(env?.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function buildCorsHeaders(request, env) {
  const origin = String(request.headers.get('Origin') || '').trim().replace(/\/+$/, '');
  const allowed = parseAllowedOrigins(env);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Vary': 'Origin',
  };

  if (origin && (allowed.length === 0 || allowed.includes(origin))) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'GET, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
  }
  return headers;
}

function jsonResponse(body, status, headers) {
  return new Response(JSON.stringify(body), { status, headers });
}

export async function onRequestOptions({ request, env }) {
  return new Response(null, {
    status: 204,
    headers: buildCorsHeaders(request, env),
  });
}

export async function onRequestGet({ request, env }) {
  const baseHeaders = buildCorsHeaders(request, env);
  const noCacheHeaders = {
    ...baseHeaders,
    'Cache-Control': 'no-store',
  };

  try {
    const url = new URL(request.url);
    const hash = String(url.searchParams.get('h') || '').trim().toLowerCase();

    if (!/^[a-f0-9]{64}$/.test(hash)) {
      return jsonResponse(
        { hit: false, answer: null, error: 'Invalid query hash' },
        400,
        noCacheHeaders
      );
    }

    if (!env?.DB) {
      return jsonResponse(
        { hit: false, answer: null, reason: 'db_not_bound' },
        200,
        noCacheHeaders
      );
    }

    const row = await env.DB.prepare(
      'SELECT answer, model_used, prompt_version, created_at FROM ai_cache WHERE query_hash = ? LIMIT 1'
    )
      .bind(hash)
      .first();

    if (!row || !row.answer) {
      return jsonResponse({ hit: false, answer: null }, 200, noCacheHeaders);
    }

    return jsonResponse(
      {
        hit: true,
        answer: String(row.answer),
        modelUsed: row.model_used ? String(row.model_used) : 'cached',
        promptVersion: row.prompt_version ? String(row.prompt_version) : null,
        createdAt: row.created_at ?? null,
      },
      200,
      {
        ...baseHeaders,
        'Cache-Control': 'public, max-age=3600, s-maxage=604800',
        'CDN-Cache-Control': 'public, max-age=604800',
      }
    );
  } catch {
    return jsonResponse(
      { hit: false, answer: null },
      200,
      noCacheHeaders
    );
  }
}
