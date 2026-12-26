/**
 * One-shot & re-runnable portal-wide OCR/CMap title repair script.
 *
 * Uses the exact same pure TypeScript utility (src/utils/nepaliOcrTitleRepair.ts)
 * used at runtime so static shards, summary shards, and UI overlay stay 100% consistent.
 *
 * Usage:
 *   npx tsx scripts/repair-ocr-titles.ts --dry-run
 *   npx tsx scripts/repair-ocr-titles.ts
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isGenericSubclauseTitle,
  isLikelyGarbledOcrTitle,
  repairNepaliOcrTitle,
} from '../src/utils/nepaliOcrTitleRepair';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const dryRun = process.argv.includes('--dry-run');
const allRowsPath = path.join(rootDir, 'src', 'data', 'all_rows.json');
const shardsDir = path.join(rootDir, 'data', 'summary-shards');
const manifestPath = path.join(shardsDir, 'manifest.json');

const DEVA_MAP: Record<string, string> = {
  '०': '0', '१': '1', '२': '2', '३': '3', '४': '4',
  '५': '5', '६': '6', '७': '7', '८': '8', '९': '9',
};

function normPdf(s: string): string {
  return String(s || '')
    .normalize('NFC')
    .replace(/^.*\//, '')
    .replace(/\.pdf$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function normSec(s: string): string {
  return String(s || '')
    .replace(/[०-९]/g, ch => DEVA_MAP[ch] || ch)
    .replace(/^(?:दफा|धारा|नियम|उपनियम|उपदफा|उपधारा|निर्देशन|बुँदा|अनुसूची)\s*/u, '')
    .replace(/[\s.।,:;\-–_()[\]]+/g, '')
    .toLowerCase();
}

function chooseBest(
  rawRow: string,
  rawSum: string,
  rawPdfSecTitle: string,
  singleUpdTitle: string
): { value: string; source: 'unchanged' | 'summary' | 'pdfSection' | 'repair' | 'updafa' } {
  const cur = String(rawRow || '').trim();
  const curBad = !cur || isLikelyGarbledOcrTitle(cur);
  if (!curBad) {
    return { value: cur, source: 'unchanged' };
  }

  // 1. Exact-section clean titleName from dafa summary shard
  const sumRep = repairNepaliOcrTitle(rawSum || '');
  if (sumRep && !isLikelyGarbledOcrTitle(sumRep) && sumRep !== cur) {
    return { value: sumRep, source: 'summary' };
  }

  // 2. Exact-section clean title from pdfSummary.importantSections
  const pdfSecRep = repairNepaliOcrTitle(rawPdfSecTitle || '');
  if (pdfSecRep && !isLikelyGarbledOcrTitle(pdfSecRep) && pdfSecRep !== cur) {
    return { value: pdfSecRep, source: 'pdfSection' };
  }

  // 3. Deterministic OCR/CMap repair on row title itself
  const rowRep = repairNepaliOcrTitle(cur);
  if (rowRep && !isLikelyGarbledOcrTitle(rowRep)) {
    return { value: rowRep, source: 'repair' };
  }

  // 4. Single clean non-generic updafaItem title ONLY if title is still garbled
  const updRep = repairNepaliOcrTitle(singleUpdTitle || '');
  if (updRep && !isLikelyGarbledOcrTitle(updRep) && !isGenericSubclauseTitle(updRep)) {
    return { value: updRep, source: 'updafa' };
  }

  // 5. Partial deterministic improvement if it genuinely cleaned tokens
  if (rowRep && rowRep !== cur) {
    return { value: rowRep, source: 'repair' };
  }

  return { value: cur, source: 'unchanged' };
}

function main() {
  const rows: any[] = JSON.parse(fs.readFileSync(allRowsPath, 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  // Build strict maps from summary shards
  const sumByKey = new Map<string, any>();
  const shardData = new Map<string, any[]>();
  for (const s of manifest.shards || []) {
    const filePath = path.join(shardsDir, s.file);
    if (!fs.existsSync(filePath)) continue;
    const arr = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    shardData.set(s.file, arr);
    for (const rec of arr) {
      const p = normPdf(rec.pdfName || rec.pdfPath);
      const sec = normSec(rec.sectionId || '');
      const anu = normSec(rec.anusuchiId || '');
      if (!p) continue;
      if (rec.recordType === 'अनुसूची' && anu) {
        sumByKey.set(`${p}||A:${anu}`, rec);
      } else if (sec) {
        sumByKey.set(`${p}||S:${sec}`, rec);
      }
    }
  }

  // Build strict map from pdfSummaries catalog (exact canonical pdfName only!)
  const pdfSecByKey = new Map<string, string>();
  if (manifest.pdfCatalogFile) {
    const catPath = path.join(shardsDir, manifest.pdfCatalogFile);
    if (fs.existsSync(catPath)) {
      const cat = JSON.parse(fs.readFileSync(catPath, 'utf8'));
      const arr = Array.isArray(cat) ? cat : cat.pdfSummaries || [];
      for (const pdfRec of arr) {
        const p = normPdf(pdfRec.pdfName || pdfRec.pdfPath);
        if (!p || !Array.isArray(pdfRec.importantSections)) continue;
        for (const isec of pdfRec.importantSections) {
          const ref = String(isec?.reference || '').trim();
          const title = String(isec?.title || '').trim();
          if (!ref || !title) continue;
          const isAnu = /अनुसूची/u.test(ref);
          const sKey = normSec(ref);
          if (!sKey) continue;
          if (!isLikelyGarbledOcrTitle(title)) {
            pdfSecByKey.set(`${p}||${isAnu ? 'A' : 'S'}:${sKey}`, title);
          }
        }
      }
    }
  }

  let beforeGarbled = 0;
  let afterGarbled = 0;
  let rowsChanged = 0;
  const counts = { summary: 0, pdfSection: 0, repair: 0, updafa: 0 };
  const sampleDiffs: string[] = [];

  for (const r of rows) {
    const isAnu = r.type === 'अनुसूची';
    const field = isAnu ? 'anusuchi_title' : 'title_name';
    const cur = String(r[field] || '').trim();
    if (!cur) continue;

    if (isLikelyGarbledOcrTitle(cur)) beforeGarbled++;

    const p = normPdf(r.pdf_name || r.pdf_path);
    const sKey = normSec(isAnu ? r.anusuchi_id || r.section_id : r.section_id || '');
    const lookupKey = p && sKey ? `${p}||${isAnu ? 'A' : 'S'}:${sKey}` : '';
    const sumRec = lookupKey ? sumByKey.get(lookupKey) : undefined;
    const pdfSecTitle = lookupKey ? pdfSecByKey.get(lookupKey) || '' : '';
    const sumTitle = sumRec ? (isAnu ? sumRec.anusuchiTitle || sumRec.titleName : sumRec.titleName) : '';
    const singleUpd =
      sumRec?.updafaItems?.length === 1 ? String(sumRec.updafaItems[0]?.title || '') : '';

    const chosen = chooseBest(cur, sumTitle, pdfSecTitle, singleUpd);
    if (chosen.value !== cur && chosen.source !== 'unchanged') {
      rowsChanged++;
      counts[chosen.source]++;
      if (sampleDiffs.length < 30 && (String(r.pdf_name || '').includes('बीमा नियमावली') || sampleDiffs.length < 20)) {
        sampleDiffs.push(`[${chosen.source}] ${(r.pdf_name || '').slice(0, 28)} | ${r.section_id || r.anusuchi_id} | "${cur}" => "${chosen.value}"`);
      }
      if (!dryRun) {
        r[field] = chosen.value;
      }
    }

    if (isLikelyGarbledOcrTitle(chosen.value)) afterGarbled++;
  }

  // Also sync clean titles directly back into summary-shards records!
  let shardRecsUpdated = 0;
  let shardsTouched = 0;
  const bestRowTitleByKey = new Map<string, { title: string; isAnu: boolean }>();
  for (const r of rows) {
    const isAnu = r.type === 'अनुसूची';
    const p = normPdf(r.pdf_name || r.pdf_path);
    const sKey = normSec(isAnu ? r.anusuchi_id || r.section_id : r.section_id || '');
    const t = String(isAnu ? r.anusuchi_title || r.title_name : r.title_name).trim();
    if (!p || !sKey || !t) continue;
    bestRowTitleByKey.set(`${p}||${isAnu ? 'A' : 'S'}:${sKey}`, { title: t, isAnu });
  }

  const hashConcat = crypto.createHash('sha1');
  for (const s of manifest.shards || []) {
    const arr = shardData.get(s.file);
    if (!arr) continue;
    let fileChanged = false;
    for (const rec of arr) {
      const isAnu = rec.recordType === 'अनुसूची';
      const field = isAnu ? 'anusuchiTitle' : 'titleName';
      const cur = String(rec[field] || '').trim();
      if (!cur) continue;
      if (!isLikelyGarbledOcrTitle(cur)) continue;

      const p = normPdf(rec.pdfName || rec.pdfPath);
      const sKey = normSec(isAnu ? rec.anusuchiId || rec.sectionId : rec.sectionId || '');
      const fromRow = p && sKey ? bestRowTitleByKey.get(`${p}||${isAnu ? 'A' : 'S'}:${sKey}`) : undefined;
      const candidate =
        fromRow && !isLikelyGarbledOcrTitle(fromRow.title)
          ? fromRow.title
          : repairNepaliOcrTitle(cur);
      const singleUpd = rec.updafaItems?.length === 1 ? String(rec.updafaItems[0]?.title || '') : '';
      const finalTitle =
        !isLikelyGarbledOcrTitle(candidate)
          ? candidate
          : singleUpd && !isLikelyGarbledOcrTitle(singleUpd) && !isGenericSubclauseTitle(singleUpd)
          ? repairNepaliOcrTitle(singleUpd)
          : candidate;

      if (finalTitle && finalTitle !== cur) {
        shardRecsUpdated++;
        fileChanged = true;
        if (!dryRun) {
          rec[field] = finalTitle;
        }
      }
    }

    if (fileChanged) {
      shardsTouched++;
      if (!dryRun) {
        const serialized = JSON.stringify(arr);
        fs.writeFileSync(path.join(shardsDir, s.file), serialized);
        s.bytes = Buffer.byteLength(serialized, 'utf8');
        s.hash = crypto.createHash('sha1').update(serialized).digest('hex').slice(0, 8);
      }
    }
    hashConcat.update(`${s.id}:${s.hash || ''}|`);
  }

  if (!dryRun) {
    fs.writeFileSync(allRowsPath, JSON.stringify(rows, null, 2));
    manifest.updatedAt = new Date().toISOString();
    manifest.contentHash = hashConcat.digest('hex').slice(0, 12);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  }

  console.log(
    JSON.stringify(
      {
        dryRun,
        totalRows: rows.length,
        beforeGarbled,
        afterGarbled,
        reducedBy: beforeGarbled - afterGarbled,
        rowsChanged,
        sources: counts,
        shardsTouched,
        shardRecsUpdated,
      },
      null,
      2
    )
  );

  // Verify Bima rule 47
  const bima47 = rows.find(
    r => String(r.pdf_name || '').includes('बीमा नियमावली २०८१') && String(r.section_id || '').includes('४७')
  );
  if (bima47) {
    console.log('\nBima rule 47 check:', JSON.stringify(bima47.title_name));
  }
  console.log('\nSample diffs:');
  sampleDiffs.forEach(d => console.log(' ', d));
}

main();
