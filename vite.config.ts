import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';
import {buildExportBundles} from './scripts/bundleExports';

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ and builds single-file + full source export bundles
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const rootDir = process.cwd();
          const distDir = path.resolve(rootDir, 'dist');
          const srcAssets = path.resolve(rootDir, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
          const distAistudioDir = path.resolve(distDir, 'assets/aistudio');
          if (fs.existsSync(distAistudioDir)) {
            for (const entry of fs.readdirSync(distAistudioDir)) {
              if (entry.startsWith('Screenrecording_')) {
                fs.rmSync(path.resolve(distAistudioDir, entry), {force: true});
              }
            }
          }
          const isExternalCi =
            Boolean(process.env.VERCEL) ||
            Boolean(process.env.CF_PAGES) ||
            Boolean(process.env.WORKERS_CI) ||
            process.env.SKIP_EXPORT_BUNDLES === '1';
          if (!isExternalCi) {
            buildExportBundles(rootDir, distDir);
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(process.cwd(), '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      ws: process.env.DISABLE_HMR === 'true' ? (false as const) : undefined,
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
