import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const allRowsPath = path.join(rootDir, 'src', 'data', 'all_rows.json');
const outDir = path.join(rootDir, 'data', 'rows');

const rawBuf = fs.readFileSync(allRowsPath);
const rows = JSON.parse(rawBuf.toString('utf8'));
const versionHash = crypto.createHash('sha1').update(rawBuf).digest('hex').slice(0, 12);

const groups = new Map();
for (const r of rows) {
  const folderName = String(r?.folder_name || 'other').trim() || 'other';
  const folderId = String(r?.folder_id || '').trim();
  let bucket = groups.get(folderName);
  if (!bucket) {
    bucket = { folderId, folderName, list: [] };
    groups.set(folderName, bucket);
  }
  if (!bucket.folderId && folderId) {
    bucket.folderId = folderId;
  }
  bucket.list.push(r);
}

fs.mkdirSync(outDir, { recursive: true });
for (const existing of fs.readdirSync(outDir)) {
  if (/^f\d+\.json$|^index\.json$/.test(existing)) {
    try {
      fs.unlinkSync(path.join(outDir, existing));
    } catch {
      // ignore
    }
  }
}

const folders = [];
let idx = 0;
for (const bucket of groups.values()) {
  const file = `f${idx}.json`;
  fs.writeFileSync(path.join(outDir, file), JSON.stringify(bucket.list));
  folders.push({
    folderId: bucket.folderId,
    folderName: bucket.folderName,
    file,
    count: bucket.list.length,
  });
  idx++;
}

const manifest = {
  versionHash,
  totalRows: rows.length,
  folders,
};

fs.writeFileSync(path.join(outDir, 'index.json'), JSON.stringify(manifest));
console.log(
  `[shard-rows] Generated ${folders.length} folder shards (${rows.length} rows, v=${versionHash}) in data/rows/`
);
