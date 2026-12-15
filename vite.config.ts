import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {fileURLToPath} from 'url';
import {defineConfig} from 'vite';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));

function readPkgAppVersion(): string {
  try {
    const raw = fs.readFileSync(path.resolve(ROOT_DIR, 'package.json'), 'utf-8').replace(/^\uFEFF/, '');
    const pkg = JSON.parse(raw) as { Version?: unknown; version?: unknown };
    const candidate =
      typeof pkg.Version === 'string' && pkg.Version.trim()
        ? pkg.Version.trim()
        : typeof pkg.version === 'string' && pkg.version.trim()
          ? pkg.version.trim()
          : '';
    return candidate || '2.0.2.0';
  } catch {
    return '2.0.2.0';
  }
}

export default defineConfig(() => {
  const disableHmr = process.env.DISABLE_HMR === 'true';
  const appVersion = readPkgAppVersion();
  return {
    // GitHub Pages project sites are served from a sub-path.
    base: './',
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
    },
    plugins: [
      react(),
      tailwindcss(),
      ...(disableHmr
        ? [
            {
              name: 'disable-vite-client-ws-when-hmr-disabled',
              apply: 'serve' as const,
              enforce: 'post' as const,
              transform(code: string, id: string) {
                if (id.replace(/\\/g, '/').endsWith('/vite/dist/client/client.mjs')) {
                  return code
                    .replace('console.debug("[vite] connecting...");', '')
                    .replace(
                      'transport.connect(createHMRHandler(handleMessage));',
                      '/* Vite WebSocket disabled when DISABLE_HMR=true */'
                    )
                    .replace(
                      'setupForwardConsoleHandler(transport, forwardConsole);',
                      '/* forwardConsole disabled when DISABLE_HMR=true */'
                    );
                }
              },
            },
          ]
        : []),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(ROOT_DIR, 'dist');
          const srcAssets = path.resolve(ROOT_DIR, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(ROOT_DIR, '.'),
      },
    },
    server: {
      host: '127.0.0.1',
      port: 3000,
      allowedHosts: ['localhost', '127.0.0.1', '::1'],
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: !disableHmr,
      ...(disableHmr ? {ws: false as const} : {}),
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: disableHmr ? null : {},
    },
  };
});
