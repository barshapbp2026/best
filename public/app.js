// =====================================================================
// Nepali PDF Voice & Text Search — $0-Safe Static + Edge Client Engine
// - Boots with ONLY /data/manifest.json (<300 KB)
// - On-demand shard-*.json + precomputed bm25-*.json
// - Strict LRU Cache (max 3 parsed shards in RAM) + IndexedDB storage
// - Tier 1: Typo-tolerant doc ranking + bare/prefixed exact section regex + BM25
// - Tier 2: Explicit "Ask AI" -> GET /api/ask-ai-cache -> miss -> Turnstile + POST /api/ask-ai-generate
// =====================================================================

const CFG = window.APP_CONFIG || {};
const TURNSTILE_SITE_KEY = String(CFG.TURNSTILE_SITE_KEY || "").trim();
const PROMPT_VERSION = String(CFG.PROMPT_VERSION || "v1");
const MAX_RAM_SHARDS = Number(CFG.MAX_RAM_SHARDS) || 3;

const IDB_NAME = "nepal_pdf_shards_v1";
const IDB_STORE = "files";
const DEVA_DIGITS = "०१२३४५६७८९";

const STOP_WORDS = new Set([
  "को", "का", "की", "मा", "ले", "लाई", "बाट", "र", "वा", "तथा", "अनि",
  "हो", "छ", "छन्", "हुन्", "भने", "भन्ने", "कुन", "के", "कसरी", "कहाँ",
  "गर्ने", "गरिने", "भएको", "हुने", "पर्ने", "सम्बन्धी", "सम्बन्धि", "त", "नै", "पनि",
  "दफा", "धारा", "नियम", "उपदफा", "उपधारा", "उपनियम", "अनुसूची", "अनुसुची",
  "the", "of", "in", "to", "for", "and", "or", "is", "are", "a", "an",
]);

const GENERIC_DOC_WORDS = new Set([
  "ऐन", "नियमाबली", "नियमावली", "निर्देशिका", "कार्बबिधि", "कार्यबिधि", "कार्यविधि",
  "अध्यादेश", "कानुन", "संहिता", "संबिधान", "नेपाल", "नेपालको", "सम्बन्धि", "सम्बन्धी",
  "संसोधन", "संशोधन", "पहिलो", "दोस्रो", "तेस्रो", "तेश्रो", "पूरा", "कागजात", "संगालो",
]);

// ---------------- Shared Nepali Normalization ----------------
function devaToAsciiDigits(str) {
  return String(str).replace(/[०-९]/g, (ch) => String(DEVA_DIGITS.indexOf(ch)));
}

function normalizeNepaliForSearch(raw) {
  if (!raw) return "";
  let s = String(raw).normalize("NFC");
  s = s.replace(/[\u200B-\u200D\uFEFF]/g, "");
  s = devaToAsciiDigits(s);
  s = s.replace(/व/g, "ब").replace(/[शष]/g, "स");
  s = s.replace(/[ँंः़]/g, "");
  // Never split multi-digit numbers (excluding ०-९ already converted to 0-9)
  s = s.replace(/([a-zA-Z\u0900-\u0965\u0970-\u097F])(\d)/g, "$1 $2");
  s = s.toLowerCase();
  s = s.replace(/[^\u0900-\u097Fa-z0-9\s]/g, " ");
  return s.replace(/\s+/g, " ").trim();
}

// Canonical query normalizer used for SHA-256 cache key (MUST match ask-ai-generate.js)
function normalizeQueryForHash(raw) {
  return normalizeNepaliForSearch(raw).slice(0, 300);
}

function stemNepaliToken(tok) {
  if (tok.length > 4) {
    return tok.replace(/(?:हरु|हरू|बाट|लाई|को|का|की|मा|ले)$/u, "");
  }
  return tok;
}

function tokenizeAllNepali(raw) {
  const norm = normalizeNepaliForSearch(raw);
  if (!norm) return [];
  const out = [];
  for (const piece of norm.split(" ")) {
    if (!piece) continue;
    if (piece.length < 2 && !/^\d+$/.test(piece)) continue;
    const stemmed = stemNepaliToken(piece);
    if (stemmed && (stemmed.length >= 2 || /^\d+$/.test(stemmed))) {
      out.push(stemmed);
    }
  }
  return out;
}

function tokenizeNepali(raw) {
  return tokenizeAllNepali(raw).filter((t) => !STOP_WORDS.has(t));
}

function extractBsYears(raw) {
  const s = devaToAsciiDigits(String(raw || "").normalize("NFC"));
  return Array.from(new Set(s.match(/\b(19|20|21)\d{2}\b/g) || []));
}

// Bounded Levenshtein (<=2) to tolerate Android voice typos like "नावजाच" <-> "नापजाच"
function editDistanceBounded(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 3;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[a.length][b.length];
}

function docTokenMatchScore(qTok, titleNorm, titleNoSpace, titleToks) {
  if (!qTok || !titleNorm) return 0;
  if (qTok.length <= 3) {
    if (titleToks.includes(qTok)) return 1;
  } else if (titleNorm.includes(qTok) || titleNoSpace.includes(qTok)) {
    return 1;
  }
  if (qTok.length >= 5) {
    for (const tt of titleToks) {
      if (Math.abs(tt.length - qTok.length) <= 2 && editDistanceBounded(qTok, tt) <= 1) return 0.9;
    }
    // Handle compound voice words missing a space (e.g. "नावजाच" vs "नाप जाँच")
    if (qTok.length >= 6) {
      const half = Math.floor(qTok.length / 2);
      const h1 = qTok.slice(0, half);
      const h2 = qTok.slice(half);
      const m1 = titleNoSpace.includes(h1) || titleToks.some((tt) => editDistanceBounded(h1, tt) <= 1);
      const m2 = titleNoSpace.includes(h2) || titleToks.some((tt) => editDistanceBounded(h2, tt) <= 1);
      if (m1 && m2) return 0.85;
    }
  }
  return 0;
}

function computeDocTitleScore(docTitle, docTokens, years) {
  if (!docTitle) return 0;
  const tn = normalizeNepaliForSearch(docTitle);
  const tns = tn.replace(/\s+/g, "");
  const tks = tokenizeAllNepali(docTitle);
  let score = 0;
  for (const qt of docTokens) {
    const w = GENERIC_DOC_WORDS.has(qt) ? 40 : 200;
    score += docTokenMatchScore(qt, tn, tns, tks) * w;
  }
  for (const yr of years) {
    score += tn.includes(yr) ? 250 : -120;
  }
  return score;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ---------------- Deterministic Multi-Section Extractor ----------------
function extractSectionTargets(query) {
  if (!query) return [];
  let mapped = devaToAsciiDigits(String(query).normalize("NFC").replace(/[\u200B-\u200D\uFEFF]/g, ""));
  mapped = mapped
    .replace(/\bdha+ra+a?\b/gi, "धारा")
    .replace(/\bda+fa+a?\b/gi, "दफा")
    .replace(/\bniyam\b/gi, "नियम")
    .replace(/\banusuchi\b/gi, "अनुसूची")
    .replace(/\barticle\b/gi, "धारा")
    .replace(/\bsection\b/gi, "दफा")
    .replace(/\brule\b/gi, "नियम")
    .replace(/\bschedule\b/gi, "अनुसूची");
  mapped = mapped.replace(/([a-zA-Z\u0900-\u0965\u0970-\u097F])(\d)/g, "$1 $2");

  const unitPat = "(अनुसूची|अनुसुची|उपदफा|उपधारा|उपनियम|दफा|धारा|नियम)";
  const numPat =
    "(\\d{1,4})(?:\\s*\\(\\s*(\\d{1,3}|[क-हa-z])\\s*\\)|\\s*(?!र(?=$|[\\s,/\\d]))([कखगघङचछजझञटठडढण])(?![\\u0900-\\u097F])|\\s*(?!(?:or|ra|ma|ko|ka|ki|le)(?![a-z]))([a-z]{1,2})(?![a-z]))?";
  const re = new RegExp(unitPat + "\\s*(?:नं\\.?|नम्बर|न\\.?|[-–—])?\\s*" + numPat, "giu");
  const contRe = new RegExp(
    "^\\s*(?:,|/|र|तथा|वा|अनि|ra|and|or|&|-)\\s*(?:" + unitPat + "\\s*)?(?:नं\\.?|नम्बर|न\\.?|[-–—])?\\s*" + numPat,
    "iu"
  );

  const out = [];
  const seen = new Set();
  const push = (rawUnit, num, paren, devaSuf) => {
    const nVal = parseInt(num, 10);
    if (nVal >= 1950 && nVal <= 2150 && !paren && !devaSuf) return false;
    const unit = rawUnit === "अनुसुची" ? "अनुसूची" : rawUnit.replace(/^उप/, "");
    const numKey = num + (devaSuf || "");
    const key = unit + ":" + numKey + (paren ? "(" + paren + ")" : "");
    const baseKey = unit + ":" + numKey;
    if (seen.has(key)) return true;
    seen.add(key);
    out.push({ unit, num, numKey, paren: paren || "", devaSuf: devaSuf || "", key, baseKey });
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

// Parse BOTH prefixed refs ("दफा 5.", "अनुसूची-७") AND bare numeric refs ("५.", "१२क.")
function parseEntrySectionRefs(e) {
  const rawRef = devaToAsciiDigits(String(e.ref || "").normalize("NFC").trim());
  const rawTitle = devaToAsciiDigits(String(e.t || "").normalize("NFC").trim());

  // 1. Trust e.ref first (prevents "अनुसूची-५: ... (नियम ५)" from masquerading as rule 5!)
  const explicitRef = extractSectionTargets(rawRef);
  if (explicitRef.length > 0) return explicitRef.map((r) => ({ ...r, isBare: false }));

  // 2. Bare numeric e.ref like "५.", "5", "१२क."
  const bareRef = rawRef.match(/^(\d{1,4})\s*([कखगघङचछजझञटठडढणa-z]{0,2})(?:\s*\(\s*(\d{1,3}|[क-हa-z])\s*\))?\.?\s*$/u);
  if (bareRef) {
    const nVal = parseInt(bareRef[1], 10);
    if (!(nVal >= 1950 && nVal <= 2150)) {
      const suf = bareRef[2] || "";
      const paren = bareRef[3] || "";
      return [{ unit: "", num: bareRef[1], numKey: bareRef[1] + suf, paren, devaSuf: suf, key: ":" + bareRef[1] + suf, baseKey: ":" + bareRef[1] + suf, isBare: true }];
    }
  }

  // 3. Fallback to e.t only when e.ref was empty/non-numeric
  const explicitTitle = extractSectionTargets(rawTitle);
  if (explicitTitle.length > 0) return explicitTitle.map((r) => ({ ...r, isBare: false }));

  const bareTitle = rawTitle.match(/^(\d{1,4})\s*([कखगघङचछजझञटठडढणa-z]{0,2})\.\s*/u);
  if (bareTitle) {
    const nVal = parseInt(bareTitle[1], 10);
    if (!(nVal >= 1950 && nVal <= 2150)) {
      const suf = bareTitle[2] || "";
      return [{ unit: "", num: bareTitle[1], numKey: bareTitle[1] + suf, paren: "", devaSuf: suf, key: ":" + bareTitle[1] + suf, baseKey: ":" + bareTitle[1] + suf, isBare: true }];
    }
  }
  return [];
}

function unitsCompatible(entryUnit, targetUnit, isBare) {
  if (isBare) return targetUnit !== "अनुसूची";
  if (entryUnit === targetUnit) return true;
  // Nepali users often say "दफा" when searching rules ("नियम") in नियमावली
  if (targetUnit === "दफा" && entryUnit === "नियम") return true;
  if (targetUnit === "नियम" && entryUnit === "दफा") return true;
  return false;
}

// ---------------- IndexedDB Persistence ----------------
let idbPromise = null;
function openIdb() {
  if (idbPromise) return idbPromise;
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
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
      const req = db.transaction(IDB_STORE, "readonly").objectStore(IDB_STORE).get(key);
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
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

// ---------------- Strict LRU Cache (max 3 parsed shards in RAM) ----------------
const shardLru = new Map();
const inFlightShards = new Map();

function lruGet(key) {
  if (!shardLru.has(key)) return null;
  const val = shardLru.get(key);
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
  const res = await fetch(path + "?v=" + encodeURIComponent(manifest?.version || "1"));
  if (!res.ok) throw new Error("HTTP " + res.status + " loading " + path);
  const data = await res.json();
  void idbSet(cacheKey, data);
  return data;
}

async function loadShardPair(meta) {
  const hit = lruGet(meta.shardKey);
  if (hit) return hit;
  if (inFlightShards.has(meta.shardKey)) return inFlightShards.get(meta.shardKey);

  const p = (async () => {
    const ver = manifest?.version || "1";
    const [shard, bm25] = await Promise.all([
      fetchJsonCached("/data/" + meta.file, ver + ":" + meta.file),
      fetchJsonCached("/data/" + meta.bm25File, ver + ":" + meta.bm25File),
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

// ---------------- Tier 1 Search: Doc-Aware Exact Regex + Precomputed BM25 ----------------
function scoreExactMatches(entries, targets, docTokens, years) {
  if (targets.length === 0) return [];
  const hits = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const refs = parseEntrySectionRefs(e);
    if (refs.length === 0) continue;

    for (const target of targets) {
      const exactFull = refs.some((r) =>
        r.numKey === target.numKey &&
        unitsCompatible(r.unit, target.unit, r.isBare) &&
        (!target.paren || !r.paren || r.paren === target.paren)
      );
      if (exactFull) {
        const docScore = computeDocTitleScore(e.docTitle, docTokens, years);
        const exactUnitBonus = refs.some((r) => !r.isBare && r.unit === target.unit) ? 25 : 0;
        const parenBonus = target.paren && refs.some((r) => r.paren === target.paren) ? 40 : 0;
        hits.push({
          entry: e,
          score: 1000 + docScore + exactUnitBonus + parenBonus,
          matchType: "exact",
        });
        break;
      }
    }
  }
  return hits;
}

function scoreBm25(bm25, entries, queryTokens, docTokens, years, topK = 12) {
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
    .map(([docIdx, score]) => {
      const entry = entries[docIdx];
      const docBoost = computeDocTitleScore(entry?.docTitle, docTokens, years) * 0.05;
      return {
        entry,
        score: score + docBoost,
        matchType: "bm25",
      };
    })
    .sort((a, b2) => b2.score - a.score)
    .slice(0, topK);
}

function pickCandidateShards(query, selectedFolder) {
  if (!manifest || !Array.isArray(manifest.shards)) return [];
  if (selectedFolder && selectedFolder !== "__all__") {
    return manifest.shards.filter((s) => s.folderId === selectedFolder).slice(0, MAX_RAM_SHARDS);
  }
  const qTokens = tokenizeNepali(query).filter((t) => !/^\d+$/.test(t));
  const years = extractBsYears(query);
  if (qTokens.length === 0 && years.length === 0) return manifest.shards.slice(0, 1);

  const ranked = manifest.shards
    .map((s) => {
      const folderNorm = normalizeNepaliForSearch(s.folderName);
      // Score against BEST individual document in the shard (prevents unrelated docs summing up!)
      let bestDocScore = 0;
      for (const dt of s.documentTitles || []) {
        const tn = normalizeNepaliForSearch(dt);
        const tns = tn.replace(/\s+/g, "");
        const tks = tokenizeAllNepali(dt);
        let ds = 0;
        for (const qt of qTokens) {
          ds += docTokenMatchScore(qt, tn, tns, tks) * (GENERIC_DOC_WORDS.has(qt) ? 6 : 25);
        }
        for (const yr of years) {
          if (tn.includes(yr)) ds += 25;
        }
        if (ds > bestDocScore) bestDocScore = ds;
      }

      if (/धारा|संबिधान|संविधान/.test(query) && /संबिधान|संविधान|1/.test(folderNorm + " " + s.folderId)) {
        bestDocScore += 12;
      }
      if (/नियम|नियमाबली|नियमावली/.test(query) && /नियम/.test(folderNorm)) {
        bestDocScore += 6;
      }
      return { meta: s, sc: bestDocScore };
    })
    .sort((a, b) => b.sc - a.sc);

  const positive = ranked.filter((r) => r.sc > 0).map((r) => r.meta);
  return (positive.length > 0 ? positive : manifest.shards).slice(0, MAX_RAM_SHARDS);
}

// ---------------- DOM Elements & State ----------------
const el = (id) => document.getElementById(id);
const queryInput = el("queryInput");
const folderSelect = el("folderSelect");
const searchForm = el("searchForm");
const micBtn = el("micBtn");
const statusText = el("statusText");
const resultsContainer = el("resultsContainer");
const aiPanel = el("aiPanel");
const askAiBtn = el("askAiBtn");
const aiStatus = el("aiStatus");
const aiAnswer = el("aiAnswer");
const aiActions = el("aiActions");
const aiSpeakBtn = el("aiSpeakBtn");
const aiCopyBtn = el("aiCopyBtn");
const turnstileSlot = el("turnstileSlot");

let lastSearchQuery = "";
let lastSearchResults = [];
let nepaliVoice = null;
let fallbackVoice = null;
let turnstileScriptPromise = null;
let turnstileWidgetId = null;

// ---------------- Progressive WebView Detection ----------------
function detectInAppWebView() {
  const ua = navigator.userAgent || "";
  return /(FBAN|FBAV|Messenger|Instagram|WhatsApp|TikTok|Line\/|Viber|MicroMessenger)/i.test(ua);
}

function initWebViewBanner() {
  if (!detectInAppWebView()) return;
  const banner = el("webviewBanner");
  const openLink = el("openChromeLink");
  const copyBtn = el("copyUrlBtn");
  const currentUrl = location.href;

  if (/Android/i.test(navigator.userAgent || "")) {
    const noProto = currentUrl.replace(/^https?:\/\//, "");
    openLink.href = "intent://" + noProto + "#Intent;scheme=https;package=com.android.chrome;end";
  } else {
    openLink.href = currentUrl;
    openLink.textContent = "Open in Safari";
  }
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(currentUrl);
      copyBtn.textContent = "कपी भयो!";
    } catch {
      copyBtn.textContent = "कपी गर्न सकिएन";
    }
  });
  banner.hidden = false;
}

// ---------------- Android-Safe Chunked Nepali TTS (speechSynthesis) ----------------
let ttsTimer = null;
let ttsRunId = 0;
let activeSpeakBtn = null;

function refreshNepaliVoice() {
  if (!("speechSynthesis" in window)) return null;
  const voices = window.speechSynthesis.getVoices() || [];
  nepaliVoice =
    voices.find((v) => String(v.lang || "").toLowerCase() === "ne-np") ||
    voices.find((v) => String(v.lang || "").toLowerCase().startsWith("ne")) ||
    null;
  fallbackVoice =
    voices.find((v) => String(v.lang || "").toLowerCase() === "hi-in") ||
    voices.find((v) => String(v.lang || "").toLowerCase().startsWith("hi")) ||
    null;
  return nepaliVoice || fallbackVoice;
}

function cleanTextForSpeech(raw) {
  return String(raw || "")
    .replace(/[•*#_~]+/g, " ")
    .replace(/[|]/g, "। ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitIntoSpeechChunks(text, maxLen = 175) {
  const clean = cleanTextForSpeech(text);
  if (!clean) return [];
  const rawParts = clean.split(/(?<=[।.?!])\s+/);
  const chunks = [];
  let buf = "";
  for (const part of rawParts) {
    if (!part) continue;
    if ((buf + " " + part).trim().length <= maxLen) {
      buf = (buf + " " + part).trim();
    } else {
      if (buf) chunks.push(buf);
      if (part.length <= maxLen) {
        buf = part;
      } else {
                const words = part.split(" ");
        buf = "";
        for (const w of words) {
          if ((buf + " " + w).trim().length <= maxLen) {
            buf = (buf + " " + w).trim();
          } else {
            if (buf) chunks.push(buf);
            buf = w;
          }
        }
      }
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

function resetSpeakBtn() {
  if (activeSpeakBtn) {
    activeSpeakBtn.textContent = "🔊 सुन्नुहोस्";
    activeSpeakBtn = null;
  }
}

function stopSpeaking() {
  ttsRunId += 1;
  if (ttsTimer) {
    clearTimeout(ttsTimer);
    ttsTimer = null;
  }
  if ("speechSynthesis" in window) {
    try { window.speechSynthesis.cancel(); } catch {}
  }
  resetSpeakBtn();
}

function speakNepali(text, btnEl) {
  if (!("speechSynthesis" in window)) {
    statusText.textContent = "तपाईँको ब्राउजरमा आवाज (TTS) समर्थित छैन।";
    return;
  }

  // Toggle stop if user clicks the same button again
  if (btnEl && activeSpeakBtn === btnEl) {
    stopSpeaking();
    return;
  }

  stopSpeaking();
  const voice = refreshNepaliVoice();
  const chunks = splitIntoSpeechChunks(text, 175);
  if (chunks.length === 0) return;

  const myRun = ttsRunId;
  if (btnEl) {
    activeSpeakBtn = btnEl;
    btnEl.textContent = "⏹ रोक्नुहोस्";
  }

  if (!nepaliVoice && fallbackVoice) {
    statusText.textContent = "नेपाली आवाज नभएकोले हिन्दी आवाजमा पढिँदैछ।";
  } else if (!voice) {
    statusText.textContent = "नेपाली आवाज डाउनलोड नभएकोले फोनको default आवाज प्रयोग हुँदैछ।";
  }

  const speakNext = (idx) => {
    if (myRun !== ttsRunId) return;
    if (idx >= chunks.length) {
      resetSpeakBtn();
      return;
    }
    const utter = new SpeechSynthesisUtterance(chunks[idx]);
    if (voice) {
      utter.voice = voice;
      utter.lang = voice.lang || "ne-NP";
    } else {
      utter.lang = "ne-NP";
    }
    utter.rate = 0.92;
    utter.pitch = 1.0;
    utter.volume = 1.0;
    utter.onend = () => {
      if (myRun !== ttsRunId) return;
      ttsTimer = setTimeout(() => speakNext(idx + 1), 40);
    };
    utter.onerror = (ev) => {
      if (myRun !== ttsRunId) return;
      if (ev && ev.error !== "interrupted" && ev.error !== "canceled") {
        statusText.textContent = "आवाज बजाउन सकिएन। फोनको Settings → Text-to-speech मा नेपाली voice जाँच्नुहोस्।";
      }
      resetSpeakBtn();
    };
    try {
      window.speechSynthesis.resume();
      window.speechSynthesis.speak(utter);
    } catch {
      statusText.textContent = "आवाज बजाउन सकिएन।";
      resetSpeakBtn();
    }
  };

  // Critical Android Chrome fix: wait briefly after cancel() before speak()
  ttsTimer = setTimeout(() => speakNext(0), 80);
}

if ("speechSynthesis" in window) {
  refreshNepaliVoice();
  window.speechSynthesis.addEventListener("voiceschanged", refreshNepaliVoice);
}

// ---------------- Progressive Nepali Voice Input (SpeechRecognition) ----------------
function initVoiceInput() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR || detectInAppWebView()) return;
  micBtn.hidden = false;
  let recognition = null;
  let listening = false;

  micBtn.addEventListener("click", () => {
    if (listening && recognition) {
      recognition.stop();
      return;
    }
    stopSpeaking();
    recognition = new SR();
    recognition.lang = "ne-NP";
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      listening = true;
      micBtn.classList.add("listening");
      statusText.textContent = "सुन्दैछु… नेपालीमा बोल्नुहोस्।";
    };
    recognition.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript || "";
      if (transcript.trim()) {
        queryInput.value = transcript.trim();
        void executeSearch(transcript.trim());
      }
    };
    recognition.onerror = (event) => {
      statusText.textContent =
        event.error === "not-allowed"
          ? "माइक्रोफोन अनुमति अस्वीकृत भयो। कृपया टेक्स्टबाट खोज्नुहोस्।"
          : "आवाज बुझ्न सकिएन। कृपया फेरि बोल्नुहोस् वा टाइप गर्नुहोस्।";
    };
    recognition.onend = () => {
      listening = false;
      micBtn.classList.remove("listening");
    };
    try {
      recognition.start();
    } catch {
      listening = false;
      micBtn.classList.remove("listening");
    }
  });
}

// ---------------- Safe DOM Rendering (Zero XSS) ----------------
function renderResults(results, elapsedMs) {
  stopSpeaking();
  resultsContainer.textContent = "";

  if (results.length === 0) {
    const empty = document.createElement("div");
    empty.className = "result-card";
    const msg = document.createElement("p");
    msg.className = "result-summary";
    msg.textContent = "मिल्दो दफा/सारांश भेटिएन। अर्को शब्द वा श्रेणी छान्नुहोस्, वा तल Ask AI प्रयोग गर्नुहोस्।";
    empty.appendChild(msg);
    resultsContainer.appendChild(empty);
    aiPanel.hidden = !lastSearchQuery;
    return;
  }

  for (const item of results) {
    const e = item.entry;
    const card = document.createElement("article");
    card.className = "result-card";

    const meta = document.createElement("div");
    meta.className = "result-meta";

    const refTag = document.createElement("span");
    refTag.className = "tag " + (item.matchType === "exact" ? "exact" : "");
    refTag.textContent = e.ref || "दफा";
    meta.appendChild(refTag);

    if (e.p) {
      const pageTag = document.createElement("span");
      pageTag.className = "tag page";
      pageTag.textContent = "पृष्ठ " + e.p;
      meta.appendChild(pageTag);
    }

    const title = document.createElement("h3");
    title.className = "result-title";
    title.textContent = e.t || e.ref || e.docTitle;

    const docLine = document.createElement("p");
    docLine.className = "result-doc";
    docLine.textContent = e.docTitle + (e.r ? " (" + e.r + ")" : "");

    const summary = document.createElement("p");
    summary.className = "result-summary";
    summary.textContent = e.s || "";

    const actions = document.createElement("div");
    actions.className = "result-actions";

    if ("speechSynthesis" in window) {
      const speakBtn = document.createElement("button");
      speakBtn.type = "button";
      speakBtn.className = "btn btn-secondary";
      speakBtn.textContent = "🔊 सुन्नुहोस्";
      speakBtn.addEventListener("click", () => {
        speakNepali((e.docTitle || "") + "। " + (e.t || e.ref || "") + "। " + (e.s || ""), speakBtn);
      });
      actions.appendChild(speakBtn);
    }

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn btn-secondary";
    copyBtn.textContent = "कपी";
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(e.docTitle + "\n" + e.ref + " — " + e.t + " (पृष्ठ " + e.p + ")\n" + e.s);
        copyBtn.textContent = "कपी भयो";
      } catch {
        copyBtn.textContent = "असफल";
      }
    });
    actions.appendChild(copyBtn);

    card.append(meta, title, docLine, summary, actions);
    resultsContainer.appendChild(card);
  }

  statusText.textContent = results.length + " नतिजा भेटियो (" + elapsedMs + " ms)";
  aiPanel.hidden = false;
}

// ---------------- Search Execution ----------------
async function executeSearch(rawQuery) {
  const q = String(rawQuery || "").trim().slice(0, 300);
  if (!q) return;

  if (!manifest) {
    statusText.textContent = "डाटा अझै लोड हुँदैछ, कृपया पर्खनुहोस्…";
    return;
  }

  const t0 = performance.now();
  lastSearchQuery = q;
  aiAnswer.hidden = true;
  aiAnswer.textContent = "";
  aiActions.hidden = true;
  aiStatus.hidden = true;

  const selectedFolder = folderSelect.value;
  const targets = pickCandidateShards(q, selectedFolder);
  if (targets.length === 0) {
    lastSearchResults = [];
    renderResults([], Math.round(performance.now() - t0));
    return;
  }

  statusText.textContent = "खोज्दैछु…";
  try {
    const pairs = await Promise.all(targets.map((m) => loadShardPair(m)));
    const sectionTargets = extractSectionTargets(q);
    const qTokens = tokenizeNepali(q);
    const docTokens = qTokens.filter((t) => !/^\d+$/.test(t));
    const years = extractBsYears(q);

    const exactHits = [];
    const bm25Hits = [];
    for (const pair of pairs) {
      const entries = pair.shard?.entries || [];
      if (sectionTargets.length > 0) {
        exactHits.push(...scoreExactMatches(entries, sectionTargets, docTokens, years));
      }
      bm25Hits.push(...scoreBm25(pair.bm25, entries, qTokens, docTokens, years, 10));
    }

    // Sort globally by doc+section relevance & deduplicate across folders (e.g. 4_p3 & 12_p1)
    const seen = new Set();
    const combined = [];
    const ordered = [
      ...exactHits.sort((a, b) => b.score - a.score),
      ...bm25Hits.sort((a, b) => b.score - a.score),
    ];
    for (const h of ordered) {
      const e = h.entry;
      const k = normalizeNepaliForSearch(e.docTitle) + "|" + normalizeNepaliForSearch(e.ref) + "|" + normalizeNepaliForSearch(e.p);
      if (seen.has(k)) continue;
      seen.add(k);
      combined.push(h);
      if (combined.length >= 10) break;
    }

    lastSearchResults = combined;
    renderResults(combined, Math.round(performance.now() - t0));
  } catch (err) {
    statusText.textContent = "खोज असफल भयो: " + err.message;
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
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.defer = true;
    s.onload = () => resolve(window.turnstile);
    s.onerror = () => reject(new Error("Turnstile load failed"));
    document.head.appendChild(s);
  });
  return turnstileScriptPromise;
}

async function getTurnstileToken() {
  if (!TURNSTILE_SITE_KEY || TURNSTILE_SITE_KEY === "YOUR_TURNSTILE_SITE_KEY") {
    throw new Error("Turnstile Site Key सेट गरिएको छैन।");
  }
  const ts = await loadTurnstileScript();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Turnstile timeout")), 45000);
    if (turnstileWidgetId !== null) {
      try { ts.remove(turnstileWidgetId); } catch {}
      turnstileWidgetId = null;
    }
    turnstileWidgetId = ts.render(turnstileSlot, {
      sitekey: TURNSTILE_SITE_KEY,
      size: "compact",
      callback: (token) => {
        clearTimeout(timer);
        resolve(token);
      },
      "error-callback": () => {
        clearTimeout(timer);
        reject(new Error("सुरक्षा प्रमाणीकरण (Turnstile) असफल भयो।"));
      },
    });
  });
}

function showAiAnswer(text, metaLabel) {
  aiAnswer.textContent = text;
  aiAnswer.hidden = false;
  aiActions.hidden = false;
  aiSpeakBtn.hidden = !("speechSynthesis" in window);
  aiStatus.textContent = metaLabel;
  aiStatus.hidden = false;
}

askAiBtn.addEventListener("click", async () => {
  if (!lastSearchQuery) return;
  askAiBtn.disabled = true;
  aiAnswer.hidden = true;
  aiActions.hidden = true;
  aiStatus.hidden = false;
  aiStatus.textContent = "क्यास जाँच्दैछु…";

  try {
    const normalizedQuery = normalizeQueryForHash(lastSearchQuery);
    const hash = await sha256Hex(PROMPT_VERSION + "\n" + normalizedQuery);

    const cacheRes = await fetch("/api/ask-ai-cache?h=" + hash, { method: "GET" });
    if (cacheRes.ok) {
      const cached = await cacheRes.json();
      if (cached && cached.answer) {
        showAiAnswer(cached.answer, "क्यासबाट तुरुन्त देखाइयो (" + (cached.modelUsed || "cached") + ")");
        return;
      }
    }

    aiStatus.textContent = "सुरक्षा प्रमाणीकरण (Turnstile) हुँदैछ…";
    const turnstileToken = await getTurnstileToken();

    aiStatus.textContent = "AI व्याख्या तयार हुँदैछ…";
    const contextText = lastSearchResults
      .slice(0, 4)
      .map((r) => "[" + r.entry.docTitle + " | " + r.entry.ref + " | पृ." + r.entry.p + "] " + r.entry.t + ": " + r.entry.s)
      .join("\n")
      .slice(0, 2800);

    const genRes = await fetch("/api/ask-ai-generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: lastSearchQuery.slice(0, 300),
        hash,
        context: contextText,
        turnstileToken,
      }),
    });

    const data = await genRes.json().catch(() => ({}));
    if (!genRes.ok || !data.answer) {
      throw new Error(data.error || "AI सर्भर त्रुटि (" + genRes.status + ")");
    }
    showAiAnswer(data.answer, "AI व्याख्या (" + (data.modelUsed || "AI") + ")");
  } catch (err) {
    aiStatus.textContent = err instanceof Error ? err.message : "AI व्याख्या लिन सकिएन।";
    aiStatus.hidden = false;
  } finally {
    askAiBtn.disabled = false;
  }
});

aiSpeakBtn.addEventListener("click", () => {
  if (aiAnswer.textContent) speakNepali(aiAnswer.textContent, aiSpeakBtn);
});

aiCopyBtn.addEventListener("click", async () => {
  if (!aiAnswer.textContent) return;
  try {
    await navigator.clipboard.writeText(aiAnswer.textContent);
    aiCopyBtn.textContent = "कपी भयो";
    setTimeout(() => { aiCopyBtn.textContent = "कपी"; }, 1500);
  } catch {
    aiCopyBtn.textContent = "असफल";
  }
});

// ---------------- Boot (ONLY loads slim manifest.json) ----------------
async function boot() {
  initWebViewBanner();
  initVoiceInput();

  try {
    const res = await fetch("/data/manifest.json", { cache: "no-cache" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    manifest = await res.json();

    const seenFolders = new Set();
    for (const s of manifest.shards || []) {
      if (seenFolders.has(s.folderId)) continue;
      seenFolders.add(s.folderId);
      const opt = document.createElement("option");
      opt.value = s.folderId;
      opt.textContent = s.folderName;
      folderSelect.appendChild(opt);
    }

    statusText.textContent = (manifest.totalDocs || 0) + " कागजात तयार (तुरुन्त खोज)";
  } catch (err) {
    statusText.textContent = "manifest.json लोड हुन सकेन (" + err.message + ")";
  }
}

searchForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void executeSearch(queryInput.value);
});

boot();
