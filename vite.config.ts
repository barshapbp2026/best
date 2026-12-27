import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig, type Plugin } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function copyDirRecursiveSync(
  srcDir: string,
  destDir: string,
  options?: { excludeSubpaths?: string[]; preferHardlink?: boolean }
) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (
      options?.excludeSubpaths?.some(
        sub => srcPath.endsWith(path.sep + sub) || srcPath.endsWith('/' + sub)
      )
    ) {
      continue;
    }
    if (entry.isDirectory()) {
      copyDirRecursiveSync(srcPath, destPath, options);
    } else if (entry.isFile()) {
      const sStat = fs.statSync(srcPath);
      if (fs.existsSync(destPath)) {
        const dStat = fs.statSync(destPath);
        if (options?.preferHardlink && sStat.ino === dStat.ino && sStat.dev === dStat.dev) {
          continue;
        }
        if (sStat.size === dStat.size && sStat.mtimeMs <= dStat.mtimeMs) continue;
        if (options?.preferHardlink) {
          try {
            fs.unlinkSync(destPath);
          } catch {
            // fallback below
          }
        }
      }
      if (options?.preferHardlink) {
        try {
          fs.linkSync(srcPath, destPath);
          continue;
        } catch {
          // Cross-device or filesystem does not allow hardlinks; fall back to copy
        }
      }
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function linkOrCopyFileSync(srcPath: string, destPath: string, preferHardlink = true) {
  if (!fs.existsSync(srcPath)) return;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const sStat = fs.statSync(srcPath);
  if (fs.existsSync(destPath)) {
    const dStat = fs.statSync(destPath);
    if (preferHardlink && sStat.ino === dStat.ino && sStat.dev === dStat.dev) {
      return;
    }
    if (sStat.size === dStat.size && sStat.mtimeMs <= dStat.mtimeMs && !preferHardlink) {
      return;
    }
    if (preferHardlink) {
      try {
        fs.unlinkSync(destPath);
      } catch {
        // fallback below
      }
    }
  }
  if (preferHardlink) {
    try {
      fs.linkSync(srcPath, destPath);
      return;
    } catch {
      // Cross-device or filesystem does not allow hardlinks; fall back to copy
    }
  }
  fs.copyFileSync(srcPath, destPath);
}

function copyRepoDataToPublicPlugin(): Plugin {
  const syncPdfjsAssets = () => {
    const pdfjsBase = path.resolve(__dirname, 'node_modules', 'pdfjs-dist');
    const publicPdfjsBase = path.resolve(__dirname, 'public', 'pdfjs');
    for (const subDir of ['cmaps', 'standard_fonts', 'wasm']) {
      try {
        copyDirRecursiveSync(path.join(pdfjsBase, subDir), path.join(publicPdfjsBase, subDir));
      } catch {
        // non-fatal
      }
    }
  };
  return {
    name: 'copy-repo-data-to-public',
    apply: 'build',
    buildStart() {
      syncPdfjsAssets();
    },
    closeBundle() {
      const publicDir = path.resolve(__dirname, 'public');
      const dataDir = path.resolve(__dirname, 'data');
      const distDir = path.resolve(__dirname, 'dist');
      const distDataDir = path.join(distDir, 'data');
      try {
        // Incrementally link/sync public/ into dist/ while skipping workspace-only assets/aistudio
        copyDirRecursiveSync(publicDir, distDir, {
          excludeSubpaths: [path.join('assets', 'aistudio')],
          preferHardlink: true,
        });

        // Hardlink canonical repo data files directly into dist/data/ (no duplicate copy in public/data/)
        // Note: monolithic summaries.json (~24.6 MB) is intentionally excluded so dist/ stays safely
        // below Cloudflare Pages' 25 MiB per-file limit; the app reads data/summary-shards/ instead.
        for (const fileName of [
          'pdfs.json',
          'pdf_voice_index.json',
          'updafa_inventory.json',
          'sabdakosh.json',
          'cleanup-report.json',
          'semantic-vectors-v1.meta.json',
          'semantic-vectors-v1.bin',
        ]) {
          try {
            linkOrCopyFileSync(path.join(dataDir, fileName), path.join(distDataDir, fileName), true);
          } catch {
            // non-fatal
          }
        }
        const staleMonolithSummaries = path.join(distDataDir, 'summaries.json');
        if (fs.existsSync(staleMonolithSummaries)) {
          try {
            fs.unlinkSync(staleMonolithSummaries);
          } catch {
            // non-fatal
          }
        }
        try {
          copyDirRecursiveSync(
            path.join(dataDir, 'summary-shards'),
            path.join(distDataDir, 'summary-shards'),
            { preferHardlink: true }
          );
        } catch {
          // non-fatal
        }
        try {
          copyDirRecursiveSync(
            path.join(dataDir, 'rows'),
            path.join(distDataDir, 'rows'),
            { preferHardlink: true }
          );
        } catch {
          // non-fatal
        }
        try {
          linkOrCopyFileSync(
            path.resolve(__dirname, 'src', 'data', 'all_rows.json'),
            path.join(distDataDir, 'all_rows.json'),
            true
          );
        } catch {
          // non-fatal
        }

        // Remove oversized (>24 MiB) emitted ONNX WASM files so Cloudflare Pages (25 MiB limit) succeeds;
        // src/workers/aiWorker.ts loads WASM from CDN on demand.
        const distAssetsDir = path.join(distDir, 'assets');
        if (fs.existsSync(distAssetsDir)) {
          for (const entry of fs.readdirSync(distAssetsDir)) {
            if (/^ort-wasm-.*\.wasm$/i.test(entry)) {
              const wasmPath = path.join(distAssetsDir, entry);
              try {
                if (fs.statSync(wasmPath).size > 24 * 1024 * 1024) {
                  fs.unlinkSync(wasmPath);
                }
              } catch {
                // non-fatal
              }
            }
          }
        }

        const distDebugAssets = path.resolve(distDir, 'assets', 'aistudio');
        if (fs.existsSync(distDebugAssets)) {
          fs.rmSync(distDebugAssets, { recursive: true, force: true });
        }
      } catch {
        // non-fatal
      }
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [copyRepoDataToPublicPlugin(), react(), tailwindcss()],
    worker: {
      format: 'es',
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
      dedupe: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'],
    },
    optimizeDeps: {
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'lucide-react',
        'fuse.js',
        'marked',
        'firebase/app',
        'firebase/auth',
        'firebase/firestore',
        'pdfjs-dist',
        'pdf-lib',
        'xlsx',
      ],
      exclude: ['@huggingface/transformers'],
    },
    build: {
      copyPublicDir: false,
      emptyOutDir: true,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('node_modules/firebase')) return 'vendor-firebase';
            if (id.includes('node_modules/pdfjs-dist')) return 'vendor-pdfjs';
            if (id.includes('node_modules/xlsx')) return 'vendor-xlsx';
            if (id.includes('node_modules/lucide-react')) return 'vendor-icons';
            if (id.includes('src/data/all_rows.json')) return 'legal-rows-data';
            if (id.includes('src/data/verified_summary_repairs.json')) {
              return 'verified-repairs-data';
            }
            if (id.includes('src/data/documents_summary.json')) {
              return 'documents-summary';
            }
            return undefined;
          },
        },
      },
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch:
        process.env.DISABLE_HMR === 'true'
          ? null
          : {
              ignored: [
                '**/public/pdfs/**',
                '**/public/pdfjs/**',
                '**/public/data/**',
                '**/data/**',
                '**/backups/**',
                '**/dist/**',
                '**/submissions_pending/**',
              ],
            },
    },
  };
});
