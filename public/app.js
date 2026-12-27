// =====================================================================
// Nepali PDF Voice & Text Search — $0-Safe Static + Edge Client Engine
// - Boots with ONLY /data/manifest.json (<300 KB)
// - On-demand shard-*.json + precomputed bm25-*.json
// - Strict LRU Cache (max 3 parsed shards in RAM) + IndexedDB storage
// - Tier 1: Deterministic exact section regex + BM25 (<10ms, $0)
// - Tier 2: Explicit "Ask AI" -> GET /api/ask-ai-cache -> miss -> Turnstile + POST /api/ask-ai-generate
// =====================================================================

const CFG = window.APP_CONFIG || {};
const TURNSTILE_SITE_KEY = String(CFG.TURNSTILE_SITE_KEY || '').trim();
const PROMPT_VERSION = String(CFG.PROMPT_VERSION || 'v1');
const MAX_RAM_SHARDS = Number(CFG.MAX_RAM_SHARDS) || 3;

const IDB_NAME = 'nepal_pdf_shards_v1';
const IDB_STORE = 'files';
const DEVA_DIGITS = '०१२३४५६७८९';

const STOP_WORDS = new Set([
  'को', 'का', 'की', 'मा', 'ले', 'लाई', 'बाट', 'र', 'वा', 'तथा', 'अनि',
  'हो', 'छ', 'छन्', 'हुन्', 'भने', 'भन्ने', 'कुन', 'के', 'कसरी', 'कहाँ',
  'गर्ने', 'गरिने', 'भएको', 'हुने', 'पर्ने', 'सम्बन्धी', 'त', 'नै', 'पनि',
  'the', 'of', 'in', 'to', 'for', 'and', 'or', 'is', 'are', 'a', 'an',
]);

// ---------------- Shared Nepali Normalization ----------------
function devaToAsciiDigits(str) {
  return String(str).replace(/[०-९]/g, (ch) => String(DEVA_DIGITS.indexOf(ch)));
}

function normalizeNepaliForSearch(raw) {
  if (!raw) return '';
  let s = String(raw).normalize('NFC');
  s = s.replace(/[\u200B-\u200D\uFEFF]/g, '');
  s = devaToAsciiDigits(s);
  s = s.replace(/व/g, 'ब').replace(/[शष]/g, 'स');
  s = s.replace(/[ँंः़]/g, '');
  // Never split multi-digit numbers (excluding ०-९ already converted to 0-9)
  s = s.replace(/([a-zA-Z\u0900-\u0965\u0970-\u097F])(\d)/g, '$1 $2');
  s = s.toLowerCase();
  s = s.replace(/[^\u0900-\u097Fa-z0-9\s]/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

// Canonical query normalizer used for SHA-256 cache key (MUST match ask-ai-generate.js)
function normalizeQueryForHash(raw) {
  return normalizeNepaliForSearch(raw).slice(0, 300);
}

function stemNepaliToken(tok) {
  if (tok.length > 4) {
    return tok.replace(/(?:हरु|हरू|बाट|लाई|को|का|की|मा|ले)$/u, '');
  }
  return tok;
}

function tokenizeNepali(raw) {
  const norm = normalizeNepaliForSearch(raw);
  if (!norm) return [];
  const out = [];
  for (const piece of norm.split(' ')) {
    if (!piece) continue;
    if (piece.length < 2 && !/^\d+$/.test(piece)) continue;
    if (STOP_WORDS.has(piece)) continue;
    const stemmed = stemNepaliToken(piece);
    if (stemmed && !STOP_WORDS.has(stemmed) && (stemmed.length >= 2 || /^\d+$/.test(stemmed))) {
      out.push(stemmed);
    }
  }
  return out;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// ---------------- Deterministic Multi-Section Extractor ----------------
// Preserves multi-digit Nepali numbers (e.g. "धारा १६८(५)", "धारा ११ र १२", "dafa 5, 8 ra 10")
function extractSectionTargets(query) {
  if (!query) return [];
  let mapped = devaToAsciiDigits(String(query).normalize('NFC').replace(/[\u200B-\u200D\uFEFF]/g, ''));
  // Map common Romanized legal words cleanly
  mapped = mapped
    .replace(/\bdha+ra+a?\b/gi, 'धारा')
    .replace(/\bda+fa+a?\b/gi, 'दफा')
    .replace(/\bniyam\b/gi, 'नियम')
    .replace(/\banusuchi\b/gi, 'अनुसूची')
    .replace(/\barticle\b/gi, 'धारा')
    .replace(/\bsection\b/gi, 'दफा')
    .replace(/\brule\b/gi, 'नियम')
    .replace(/\bschedule\b/gi, 'अनुसूची');
  // Insert space between letter and digit WITHOUT splitting multi-digit numbers
  mapped = mapped.replace(/([a-zA-Z\u0900-\u0965\u0970-\u097F])(\d)/g, '$1 $2');

  const unitPat = '(अनुसूची|अनुसुची|उपदफा|उपधारा|उपनियम|दफा|धारा|नियम)';
  // Exclude conjunctions र, or, ra, ma, ko, ka, ki, le from acting as section letter suffixes
  const numPat =
    '(\\d{1,4})(?:\\s*\\(\\s*(\\d{1,3}|[क-हa-z])\\s*\\)|\\s*(?!र(?=$|[\\s,/\\d]))([कखगघङचछजझञटठडढण])(?![\\u0900-\\u097F])|\\s*(?!(?:or|ra|ma|ko|ka|ki|le)(?![a-z]))([a-z]{1,2})(?![a-z]))?';
  const re = new RegExp(`${unitPat}\\s*(?:नं\\.?|नम्बर|न\\.?)?\\s*${numPat}`, 'giu');
  const contRe = new RegExp(
    `^\\s*(?:,|/|र|तथा|वा|अनि|ra|and|or|&|-)\\s*(?:${unitPat}\\s*)?(?:नं\\.?|नम्बर|न\\.?)?\\s*${numPat}`,
    'iu'
  );

  const out = [];
  const seen = new Set();
  const push = (rawUnit, num, paren, devaSuf) => {
    const nVal = parseInt(num, 10);
    if (nVal >= 1950 && nVal <= 2150 && !paren && !devaSuf) return false; // ignore BS years
    const unit = rawUnit === 'अनुसुची' ? 'अनुसूची' : rawUnit.replace(/^उप/, '');
    const key = `${unit}:${num}${devaSuf || ''}${paren ? `(${paren})` : ''}`;
    const baseKey = `${unit}:${num}${devaSuf || ''}`;
    if (seen.has(key)) return true;
    seen.add(key);
    out.push({ unit, num, paren: paren || '', devaSuf: devaSuf || '', key, baseKey });
    return true;
  };

  let lastEnd = -1;
  for (const m of mapped.matchAll(re)) {
    if (!m[1] || !m[2] || (m.index ?? 0) < lastEnd) continue;
    if (!push(m[1], m[2], m[3], m[4])) continue;
    let cursor = (m.index ?? 0) + m[0].length;
    lastEnd = cursor;
    for (let hop = 0; hop < 5; hop++) {
      const c = contRe.exec(mapped.slice(cursor));
      if (!c || !c[2]) break;
      if (!push(c[1] || m[1], c[2], c[3], c[4])) break;
      cursor += c[0].length;
      lastEnd = cursor;
    }
  }
  return out;
}

// ---------------- IndexedDB Persistence ----------------
let idbPromise = null;
function openIdb() {
  if (idbPromise) return idbPromise;
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return idbPromise;
}

async function idbGet(key) {
  const db = await openIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbSet(key, val) {
  const db = await openIdb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

// ---------------- Strict LRU Cache (max 3 parsed shards in RAM) ----------------
const shardLru = new Map(); // shardKey -> { shard, bm25 }
const inFlightShards = new Map();

function lruGet(key) {
  if (!shardLru.has(key)) return null;
  const val = shardLru.get(key);
  // Refresh recency
  shardLru.delete(key);
  shardLru.set(key, val);
  return val;
}

function lruSet(key, val) {
  if (shardLru.has(key)) shardLru.delete(key);
  shardLru.set(key, val);
  while (shardLru.size > MAX_RAM_SHARDS) {
    const oldestKey = shardLru.keys().next().value;
    shardLru.delete(oldestKey);
  }
}

let manifest = null;

async function fetchJsonCached(path, cacheKey) {
  const cached = await idbGet(cacheKey);
  if (cached) return cached;
  const res = await fetch(`${path}?v=${encodeURIComponent(manifest?.version || '1')}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${path}`);
  const data = await res.json();
  void idbSet(cacheKey, data);
  return data;
}

async function loadShardPair(meta) {
  const hit = lruGet(meta.shardKey);
  if (hit) return hit;
  if (inFlightShards.has(meta.shardKey)) return inFlightShards.get(meta.shardKey);

  const p = (async () => {
    const ver = manifest?.version || '1';
    const [shard, bm25] = await Promise.all([
      fetchJsonCached(`/data/${meta.file}`, `${ver}:${meta.file}`),
      fetchJsonCached(`/data/${meta.bm25File}`, `${ver}:${meta.bm25File}`),
    ]);
    const pair = { meta, shard, bm25 };
    lruSet(meta.shardKey, pair);
    return pair;
  })().finally(() => {
    inFlightShards.delete(meta.shardKey);
  });

  inFlightShards.set(meta.shardKey, p);
  return p;
}

// ---------------- Tier 1 Search: Exact Regex + Precomputed BM25 ----------------
function scoreExactMatches(entries, targets) {
  if (targets.length === 0) return [];
  const hits = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const refExtracted = extractSectionTargets(`${e.ref || ''} ${e.t || ''}`);
    if (refExtracted.length === 0) continue;
    for (const target of targets) {
      const exactFull = refExtracted.some((r) => r.key === target.key);
      const exactBase = !exactFull && target.paren && refExtracted.some((r) => r.baseKey === target.baseKey);
      if (exactFull || exactBase) {
        hits.push({
          entry: e,
          score: exactFull ? 1000 : 850,
          matchType: 'exact',
        });
        break;
      }
    }
  }
  return hits;
}

function scoreBm25(bm25, entries, queryTokens, topK = 12) {
  if (!bm25 || !bm25.postings || queryTokens.length === 0) return [];
  const { k1, b, docCount, avgdl, docLengths, postings } = bm25;
  if (!docCount || !avgdl) return [];

  const scores = new Map();
  for (const term of new Set(queryTokens)) {
    const list = postings[term];
    if (!list || list.length === 0) continue;
    const df = list.length;
    const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
    for (const [docIdx, tf] of list) {
      const dl = docLengths[docIdx] || avgdl;
      const denom = tf + k1 * (1 - b + b * (dl / avgdl));
      const inc = idf * ((tf * (k1 + 1)) / denom);
      scores.set(docIdx, (scores.get(docIdx) || 0) + inc);
    }
  }

  return Array.from(scores.entries())
    .sort((a, b2) => b2[1] - a[1])
    .slice(0, topK)
    .map(([docIdx, score]) => ({
      entry: entries[docIdx],
      score,
      matchType: 'bm25',
    }));
}

function pickCandidateShards(query, selectedFolder) {
  if (!manifest || !Array.isArray(manifest.shards)) return [];
  if (selectedFolder && selectedFolder !== '__all__') {
    return manifest.shards.filter((s) => s.folderId === selectedFolder).slice(0, MAX_RAM_SHARDS);
  }
  const qTokens = tokenizeNepali(query);
  if (qTokens.length === 0) return manifest.shards.slice(0, 1);

  // Rank shards by slim manifest folderName + documentTitles (keeps RAM tiny!)
  const ranked = manifest.shards
    .map((s) => {
      const titleBlob = normalizeNepaliForSearch(`${s.folderName} ${(s.documentTitles || []).join(' ')}`);
      let sc = 0;
      for (const tok of qTokens) {
        if (titleBlob.includes(tok)) sc += 10;
      }
      if (/धारा|संबिधान|संविधान/.test(query) && /संबिधान|संविधान|1/.test(`${s.folderName} ${s.folderId}`)) {
        sc += 12;
      }
      if (/नियम|नियमाबली|नियमावली/.test(query) && /नियम/.test(s.folderName)) {
        sc += 8;
      }
      return { meta: s, sc };
    })
    .sort((a, b) => b.sc - a.sc);

  const positive = ranked.filter((r) => r.sc > 0).map((r) => r.meta);
  // Load at most MAX_RAM_SHARDS (3) shards per query so mobile RAM stays <30 MB
  return (positive.length > 0 ? positive : manifest.shards).slice(0, MAX_RAM_SHARDS);
}

// ---------------- DOM Elements & State ----------------
const el = (id) => document.getElementById(id);
const queryInput = el('queryInput');
const folderSelect = el('folderSelect');
const searchForm = el('searchForm');
const searchBtn = el('searchBtn');
const micBtn = el('micBtn');
const statusText = el('statusText');
const resultsContainer = el('resultsContainer');
const aiPanel = el('aiPanel');
const askAiBtn = el('askAiBtn');
const aiStatus = el('aiStatus');
const aiAnswer = el('aiAnswer');
const aiActions = el('aiActions');
const aiSpeakBtn = el('aiSpeakBtn');
const aiCopyBtn = el('aiCopyBtn');
const turnstileSlot = el('turnstileSlot');

let lastSearchQuery = '';
let lastSearchResults = [];
let nepaliVoice = null;
let turnstileScriptPromise = null;
let turnstileWidgetId = null;

// ---------------- Progressive WebView Detection ----------------
function detectInAppWebView() {
  const ua = navigator.userAgent || '';
  return /(FBAN|FBAV|Messenger|Instagram|WhatsApp|TikTok|Line\/|Viber|MicroMessenger)/i.test(ua);
}

function initWebViewBanner() {
  if (!detectInAppWebView()) return;
  const banner = el('webviewBanner');
  const openLink = el('openChromeLink');
  const copyBtn = el('copyUrlBtn');
  const currentUrl = location.href;

  if (/Android/i.test(navigator.userAgent || '')) {
    const noProto = currentUrl.replace(/^https?:\/\//, '');
    openLink.href = `intent://${noProto}#Intent;scheme=https;package=com.android.chrome;end`;
  } else {
    openLink.href = currentUrl;
    openLink.textContent = 'Open in Safari';
  }
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(currentUrl);
      copyBtn.textContent = 'कपी भयो!';
    } catch {
      copyBtn.textContent = 'कपी गर्न सकिएन';
    }
  });
  banner.hidden = false;
}

// ---------------- Progressive Nepali TTS (speechSynthesis) ----------------
function refreshNepaliVoice() {
  if (!('speechSynthesis' in window)) return;
  const voices = window.speechSynthesis.getVoices() || [];
  nepaliVoice =
    voices.find((v) => String(v.lang || '').toLowerCase() === 'ne-np') ||
    voices.find((v) => String(v.lang || '').toLowerCase().startsWith('ne')) ||
    null;
  // Gracefully show/hide AI Read Aloud button depending on real ne-NP voice availability
  if (aiAnswer.textContent && !aiAnswer.hidden) {
    aiSpeakBtn.hidden = !nepaliVoice;
  }
}

function speakNepali(text) {
  if (!nepaliVoice || !('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text);
  utter.voice = nepaliVoice;
  utter.lang = nepaliVoice.lang || 'ne-NP';
  utter.rate = 0.95;
  window.speechSynthesis.speak(utter);
}

if ('speechSynthesis' in window) {
  refreshNepaliVoice();
  window.speechSynthesis.addEventListener('voiceschanged', refreshNepaliVoice);
}

// ---------------- Progressive Nepali Voice Input (SpeechRecognition) ----------------
function initVoiceInput() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR || detectInAppWebView()) return; // Hide mic gracefully if unsupported or in WebView
  micBtn.hidden = false;
  let recognition = null;
  let listening = false;

  micBtn.addEventListener('click', () => {
    if (listening && recognition) {
      recognition.stop();
      return;
    }
    recognition = new SR();
    recognition.lang = 'ne-NP';
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      listening = true;
      micBtn.classList.add('listening');
      statusText.textContent = 'सुन्दैछु… नेपालीमा बोल्नुहोस्।';
    };
    recognition.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript || '';
      if (transcript.trim()) {
        queryInput.value = transcript.trim();
        void executeSearch(transcript.trim());
      }
    };
    recognition.onerror = (event) => {
      statusText.textContent =
        event.error === 'not-allowed'
          ? 'माइक्रोफोन अनुमति अस्वीकृत भयो। कृपया टेक्स्टबाट खोज्नुहोस्।'
          : 'आवाज बुझ्न सकिएन। कृपया फेरि बोल्नुहोस् वा टाइप गर्नुहोस्।';
    };
    recognition.onend = () => {
      listening = false;
      micBtn.classList.remove('listening');
    };
    try {
      recognition.start();
    } catch {
      listening = false;
      micBtn.classList.remove('listening');
    }
  });
}

// ---------------- Safe DOM Rendering (Zero XSS) ----------------
function renderResults(results, elapsedMs) {
  resultsContainer.textContent = '';

  if (results.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'result-card';
    const msg = document.createElement('p');
    msg.className = 'result-summary';
    msg.textContent = 'मिल्दो दफा/सारांश भेटिएन। अर्को शब्द वा श्रेणी छान्नुहोस्, वा तल Ask AI प्रयोग गर्नुहोस्।';
    empty.appendChild(msg);
    resultsContainer.appendChild(empty);
    aiPanel.hidden = !lastSearchQuery;
    return;
  }

  for (const item of results) {
    const e = item.entry;
    const card = document.createElement('article');
    card.className = 'result-card';

    const meta = document.createElement('div');
    meta.className = 'result-meta';

    const refTag = document.createElement('span');
    refTag.className = `tag ${item.matchType === 'exact' ? 'exact' : ''}`;
    refTag.textContent = e.ref || 'दफा';
    meta.appendChild(refTag);

    if (e.p) {
      const pageTag = document.createElement('span');
      pageTag.className = 'tag page';
      pageTag.textContent = `पृष्ठ ${e.p}`;
      meta.appendChild(pageTag);
    }

    const title = document.createElement('h3');
    title.className = 'result-title';
    title.textContent = e.t || e.ref || e.docTitle;

    const docLine = document.createElement('p');
    docLine.className = 'result-doc';
    docLine.textContent = e.docTitle + (e.r ? ` (${e.r})` : '');

    const summary = document.createElement('p');
    summary.className = 'result-summary';
    summary.textContent = e.s || '';

    const actions = document.createElement('div');
    actions.className = 'result-actions';

    if (nepaliVoice) {
      const speakBtn = document.createElement('button');
      speakBtn.type = 'button';
      speakBtn.className = 'btn btn-secondary';
      speakBtn.textContent = '🔊 सुन्नुहोस्';
      speakBtn.addEventListener('click', () => {
        speakNepali(`${e.docTitle} ${e.ref || ''} ${e.t || ''}। ${e.s || ''}`);
      });
      actions.appendChild(speakBtn);
    }

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn btn-secondary';
    copyBtn.textContent = 'कपी';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(`${e.docTitle}\n${e.ref} — ${e.t} (पृष्ठ ${e.p})\n${e.s}`);
        copyBtn.textContent = 'कपी भयो';
      } catch {
        copyBtn.textContent = 'असफल';
      }
    });
    actions.appendChild(copyBtn);

    card.append(meta, title, docLine, summary, actions);
    resultsContainer.appendChild(card);
  }

  statusText.textContent = `${results.length} नतिजा भेटियो (${elapsedMs} ms)`;
  aiPanel.hidden = false;
}

// ---------------- Search Execution ----------------
async function executeSearch(rawQuery) {
  const q = String(rawQuery || '').trim().slice(0, 300);
  if (!q) return;

  if (!manifest) {
    statusText.textContent = 'डाटा अझै लोड हुँदैछ, कृपया पर्खनुहोस्…';
    return;
  }

  const t0 = performance.now();
  lastSearchQuery = q;
  aiAnswer.hidden = true;
  aiAnswer.textContent = '';
  aiActions.hidden = true;
  aiStatus.hidden = true;

  const selectedFolder = folderSelect.value;
  const targets = pickCandidateShards(q, selectedFolder);
  if (targets.length === 0) {
    lastSearchResults = [];
    renderResults([], Math.round(performance.now() - t0));
    return;
  }

  statusText.textContent = 'खोज्दैछु…';
  try {
    const pairs = await Promise.all(targets.map((m) => loadShardPair(m)));
    const sectionTargets = extractSectionTargets(q);
    const qTokens = tokenizeNepali(q);

    const exactHits = [];
    const bm25Hits = [];
    for (const pair of pairs) {
      const entries = pair.shard?.entries || [];
      if (sectionTargets.length > 0) {
        exactHits.push(...scoreExactMatches(entries, sectionTargets));
      }
      bm25Hits.push(...scoreBm25(pair.bm25, entries, qTokens, 10));
    }

    // Deduplicate keeping exact regex hits strictly on top
    const seen = new Set();
    const combined = [];
    for (const h of [...exactHits.sort((a, b) => b.score - a.score), ...bm25Hits.sort((a, b) => b.score - a.score)]) {
      const k = `${h.entry.d}|${h.entry.ref}|${h.entry.p}|${h.entry.t}`;
      if (seen.has(k)) continue;
      seen.add(k);
      combined.push(h);
      if (combined.length >= 10) break;
    }

    lastSearchResults = combined;
    renderResults(combined, Math.round(performance.now() - t0));
  } catch (err) {
    statusText.textContent = `खोज असफल भयो: ${err.message}`;
  }
}

// ---------------- Tier 2: Lazy Turnstile + Split Cache/Generate Endpoints ----------------
function loadTurnstileScript() {
  if (turnstileScriptPromise) return turnstileScriptPromise;
  turnstileScriptPromise = new Promise((resolve, reject) => {
    if (window.turnstile) {
      resolve(window.turnstile);
      return;
    }
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.defer = true;
    s.onload = () => resolve(window.turnstile);
    s.onerror = () => reject(new Error('Turnstile load failed'));
    document.head.appendChild(s);
  });
  return turnstileScriptPromise;
}

async function getTurnstileToken() {
  if (!TURNSTILE_SITE_KEY || TURNSTILE_SITE_KEY === 'YOUR_TURNSTILE_SITE_KEY') {
    throw new Error('Turnstile Site Key सेट गरिएको छैन।');
  }
  const ts = await loadTurnstileScript();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Turnstile timeout')), 45000);
    if (turnstileWidgetId !== null) {
      try { ts.remove(turnstileWidgetId); } catch {}
      turnstileWidgetId = null;
    }
    turnstileWidgetId = ts.render(turnstileSlot, {
      sitekey: TURNSTILE_SITE_KEY,
      size: 'compact',
      callback: (token) => {
        clearTimeout(timer);
        resolve(token);
      },
      'error-callback': () => {
        clearTimeout(timer);
        reject(new Error('सुरक्षा प्रमाणीकरण (Turnstile) असफल भयो।'));
      },
    });
  });
}

function showAiAnswer(text, metaLabel) {
  aiAnswer.textContent = text;
  aiAnswer.hidden = false;
  aiActions.hidden = false;
  aiSpeakBtn.hidden = !nepaliVoice;
  aiStatus.textContent = metaLabel;
  aiStatus.hidden = false;
}

askAiBtn.addEventListener('click', async () => {
  if (!lastSearchQuery) return;
  askAiBtn.disabled = true;
  aiAnswer.hidden = true;
  aiActions.hidden = true;
  aiStatus.hidden = false;
  aiStatus.textContent = 'क्यास जाँच्दैछु…';

  try {
    const normalizedQuery = normalizeQueryForHash(lastSearchQuery);
    const hash = await sha256Hex(`${PROMPT_VERSION}\n${normalizedQuery}`);

    // STEP 1: Cacheable GET endpoint (NO Turnstile, NO cookies -> 0 Function calls on Edge hit!)
    const cacheRes = await fetch(`/api/ask-ai-cache?h=${hash}`, { method: 'GET' });
    if (cacheRes.ok) {
      const cached = await cacheRes.json();
      if (cached && cached.answer) {
        showAiAnswer(cached.answer, `क्यासबाट तुरुन्त देखाइयो (${cached.modelUsed || 'cached'})`);
        return;
      }
    }

    // STEP 2: Cache miss (404) -> verify Turnstile -> POST /api/ask-ai-generate
    aiStatus.textContent = 'सुरक्षा प्रमाणीकरण (Turnstile) हुँदैछ…';
    const turnstileToken = await getTurnstileToken();

    aiStatus.textContent = 'AI व्याख्या तयार हुँदैछ…';
    const contextText = lastSearchResults
      .slice(0, 4)
      .map((r) => `[${r.entry.docTitle} | ${r.entry.ref} | पृ.${r.entry.p}] ${r.entry.t}: ${r.entry.s}`)
      .join('\n')
      .slice(0, 2800);

    const genRes = await fetch('/api/ask-ai-generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: lastSearchQuery.slice(0, 300),
        hash,
        context: contextText,
        turnstileToken,
      }),
    });

    const data = await genRes.json().catch(() => ({}));
    if (!genRes.ok || !data.answer) {
      throw new Error(data.error || `AI सर्भर त्रुटि (${genRes.status})`);
    }
    showAiAnswer(data.answer, `AI व्याख्या (${data.modelUsed || 'AI'})`);
  } catch (err) {
    aiStatus.textContent = err instanceof Error ? err.message : 'AI व्याख्या लिन सकिएन।';
    aiStatus.hidden = false;
  } finally {
    askAiBtn.disabled = false;
  }
});

aiSpeakBtn.addEventListener('click', () => {
  if (aiAnswer.textContent) speakNepali(aiAnswer.textContent);
});

aiCopyBtn.addEventListener('click', async () => {
  if (!aiAnswer.textContent) return;
  try {
    await navigator.clipboard.writeText(aiAnswer.textContent);
    aiCopyBtn.textContent = 'कपी भयो';
    setTimeout(() => { aiCopyBtn.textContent = 'कपी'; }, 1500);
  } catch {
    aiCopyBtn.textContent = 'असफल';
  }
});

// ---------------- Boot (ONLY loads slim manifest.json) ----------------
async function boot() {
  initWebViewBanner();
  initVoiceInput();

  try {
    const res = await fetch('/data/manifest.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    manifest = await res.json();

    const seenFolders = new Set();
    for (const s of manifest.shards || []) {
      if (seenFolders.has(s.folderId)) continue;
      seenFolders.add(s.folderId);
      const opt = document.createElement('option');
      opt.value = s.folderId;
      opt.textContent = s.folderName;
      folderSelect.appendChild(opt);
    }

    statusText.textContent = `${manifest.totalDocs || 0} कागजात तयार (तुरुन्त खोज)`;
  } catch (err) {
    statusText.textContent = `manifest.json लोड हुन सकेन (${err.message})`;
  }
}

searchForm.addEventListener('submit', (e) => {
  e.preventDefault();
  void executeSearch(queryInput.value);
});

boot();
