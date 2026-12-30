/**
 * Cloudflare Pages Function — Transparent /api/* Proxy to the Node/Vercel Backend.
 *
 * Set API_PROXY_ORIGIN in Cloudflare Pages > Settings > Environment variables
 * (example: https://your-project.vercel.app) with NO trailing slash.
 *
 * Why a Pages Function instead of public/_redirects?
 * Cloudflare Pages does NOT support external 200 reverse-proxies in _redirects.
 */

interface CfEnv {
  API_PROXY_ORIGIN?: string;
}

interface CfEventContext {
  request: Request;
  env: CfEnv;
  params: { path?: string | string[] };
}

const STRIP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'accept-encoding',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
]);

export async function onRequest(context: CfEventContext): Promise<Response> {
  const { request, env } = context;
  const rawOrigin = String(env.API_PROXY_ORIGIN || '').trim().replace(/\/+$/, '');

  if (!rawOrigin || !/^https?:\/\//i.test(rawOrigin)) {
    return new Response(
      JSON.stringify({
        error:
          'API_PROXY_ORIGIN is not configured in Cloudflare Pages Environment variables (set it to your Vercel backend URL, e.g. https://your-app.vercel.app).',
      }),
      {
        status: 503,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    );
  }

  const incomingUrl = new URL(request.url);
  const targetUrl = `${rawOrigin}${incomingUrl.pathname}${incomingUrl.search}`;

  const headers = new Headers();
  request.headers.forEach((value, key) => {
    if (!STRIP_REQUEST_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  });
  headers.set('x-forwarded-host', incomingUrl.host);
  headers.set('x-forwarded-proto', incomingUrl.protocol.replace(':', ''));

  const method = request.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';

  let upstream: Response;
  try {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 25000) : null;
    try {
      upstream = await fetch(targetUrl, {
        method,
        headers,
        body: hasBody ? request.body : undefined,
        redirect: 'manual',
        signal: ctrl?.signal,
      });
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Upstream backend unreachable';
    return new Response(
      JSON.stringify({
        error: `Backend proxy request failed (${rawOrigin}): ${msg}`,
      }),
      {
        status: 502,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    );
  }

  const responseHeaders = new Headers(upstream.headers);
  responseHeaders.delete('content-encoding');
  responseHeaders.delete('content-length');

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}
