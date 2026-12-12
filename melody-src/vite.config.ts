import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

/** Changes on every build so GitHub Pages cannot reuse a stale song JSON. */
const buildId = Date.now().toString(36);

const root = path.dirname(fileURLToPath(import.meta.url));
const songsDir = path.resolve(root, 'songs');

function melodySongs(): Plugin {
  const contentType: Record<string, string> = {
    '.json': 'application/json; charset=utf-8',
    '.mp3': 'audio/mpeg',
  };
  return {
    name: 'melody-songs',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const raw = req.url?.split('?')[0] ?? '';
        if (!raw.startsWith('/songs/')) return next();
        const rel = decodeURIComponent(raw.slice('/songs/'.length));
        const file = path.normalize(path.join(songsDir, rel));
        if (file !== songsDir && !file.startsWith(`${songsDir}${path.sep}`)) {
          res.statusCode = 403;
          res.end('forbidden');
          return;
        }
        fs.stat(file, (error, stat) => {
          if (error || !stat.isFile()) return next();
          const type = contentType[path.extname(file)] ?? 'application/octet-stream';
          res.setHeader('content-type', type);
          res.setHeader('accept-ranges', 'bytes');
          res.setHeader('content-length', String(stat.size));
          fs.createReadStream(file).pipe(res);
        });
      });
    },
    closeBundle() {
      if (!fs.existsSync(songsDir)) {
        throw new Error('找不到 melody-src/songs，建置無法保留曲庫。');
      }
      fs.cpSync(songsDir, path.resolve(root, '../melody/songs'), { recursive: true });
    },
  };
}

export default defineConfig({
  base: './',
  define: {
    __MELODY_BUILD_ID__: JSON.stringify(buildId),
  },
  plugins: [melodySongs()],
  build: {
    outDir: path.resolve(root, '../melody'),
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2020',
    cssCodeSplit: false,
    chunkSizeWarningLimit: 4000,
    assetsInlineLimit: 4096,
  },
});
