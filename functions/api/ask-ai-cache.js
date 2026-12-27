// Cloudflare Pages Function: GET /api/ask-ai-cache?h=<sha256>
// Binding required: D1 database bound as "DB"

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const hash = String(url.searchParams.get('h') || '').trim().toLowerCase();

  if (!/^[a-f0-9]{64}$/.test(hash)) {
    return new Response(JSON.stringify({ error: 'Invalid SHA-256 hash parameter.' }), {
      status: 400,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'CDN-Cache-Control': 'no-store',
      },
    });
  }

  if (!env.DB) {
    return new Response(JSON.stringify({ error: 'Cache database not configured.' }), {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'CDN-Cache-Control': 'no-store',
      },
    });
  }

  try {
    // Uses PRIMARY KEY index on query_hash (1 row read, zero full-table scan)
    const row = await env.DB.prepare(
      'SELECT answer, model_used, prompt_version, created_at FROM ai_cache WHERE query_hash = ?1 LIMIT 1'
    )
      .bind(hash)
      .first();

    if (!row || !row.answer) {
      return new Response(JSON.stringify({ hit: false }), {
        status: 404,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'CDN-Cache-Control': 'no-store',
        },
      });
    }

    // NO Set-Cookie header so Cloudflare Edge Cache Rule caches this response cleanly
    return new Response(
      JSON.stringify({
        hit: true,
        answer: row.answer,
        modelUsed: row.model_used || 'cached',
        promptVersion: row.prompt_version || 'v1',
        createdAt: row.created_at,
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=604800',
          'CDN-Cache-Control': 'public, max-age=604800',
          'X-Cache-Source': 'd1',
        },
      }
    );
  } catch (err) {
    console.error('[ask-ai-cache] D1 lookup failed:', err?.message || err);
    return new Response(JSON.stringify({ hit: false }), {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'CDN-Cache-Control': 'no-store',
      },
    });
  }
}

export async function onRequest() {
  return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
    status: 405,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Allow': 'GET',
      'Cache-Control': 'no-store',
    },
  });
}
