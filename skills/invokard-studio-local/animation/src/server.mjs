// Local server for the render page: the bundle, the project's public/ folder, fonts and frames of video files
// extracted with ffmpeg. Fonts come from the bundled library (animation/fonts) first, then from the project's cache
// (.invokard/fonts), and only then from Google Fonts, downloaded once and cached so later renders work offline.
// A local-only build (a LOCAL_ONLY file next to package.json, or INVOKARD_OFFLINE=1) never uses the network.
import http from 'node:http';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {dirname, extname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.avif': 'image/avif',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf', '.mp4': 'video/mp4',
  '.webm': 'video/webm', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
};
const sha = (s) => createHash('sha1').update(s).digest('hex').slice(0, 20);

// Bundled open-licensed fonts (built with tools/fetch_fonts.mjs): family name -> folder with font.css and its files.
const LIB = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'fonts');
const LIBRARY = (() => { try { return JSON.parse(readFileSync(join(LIB, 'index.json'), 'utf8')); } catch { return {}; } })();
export const bundledFonts = () => Object.keys(LIBRARY);
export const OFFLINE = process.env.INVOKARD_OFFLINE === '1' || existsSync(resolve(LIB, '..', 'LOCAL_ONLY'));

const inside = (base, rel) => {
  const full = resolve(base, rel);
  return full === resolve(base) || full.startsWith(resolve(base) + sep) ? full : null;
};
const send = (res, status, body, type = 'text/plain; charset=utf-8') => {
  res.writeHead(status, {'content-type': type, 'cache-control': 'no-store'});
  res.end(body);
};
const sendFile = (res, file) => {
  if (!file || !existsSync(file) || !statSync(file).isFile()) return send(res, 404, `Not found: ${file || ''}`);
  res.writeHead(200, {'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'public, max-age=3600', 'access-control-allow-origin': '*'});
  createReadStream(file).pipe(res);
};

// ---------------------------------------------------------------- fonts (local build: bundled families only)
async function fontCss(res, search) {
  const family = (new URLSearchParams(search).get('family') || '').split(':')[0];
  if (LIBRARY[family]) return sendFile(res, join(LIB, LIBRARY[family], 'font.css'));
  return send(res, 404, `The font "${family}" is not bundled with this local build. Bundled: ${bundledFonts().join(', ')}. ` +
    'Or put your own font file in public/ and declare it with @font-face.');
}

// ---------------------------------------------------------------- video frames
// Each video is decoded once per render at the composition's frame rate into JPEG frames (best quality), shared by
// every tab. The frame for time t is frame floor(t * fps).
function videoFrames(ffmpeg, source, fps, videoDir, cache) {
  const key = `${source}|${fps}`;
  if (!cache.has(key)) {
    const dir = join(videoDir, sha(key));
    mkdirSync(dir, {recursive: true});
    cache.set(key, new Promise((resolveFrames, reject) => {
      const p = spawn(ffmpeg, ['-v', 'error', '-i', source, '-an', '-vf', `fps=${fps}`, '-q:v', '2', join(dir, '%06d.jpg')]);
      let err = '';
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', reject);
      p.on('close', (code) => {
        const count = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.jpg')).length : 0;
        if (code !== 0 || !count) reject(new Error(`ffmpeg could not read the video ${source}: ${err.trim().split('\n').pop()}`));
        else resolveFrames({dir, count});
      });
    }));
  }
  return cache.get(key);
}

export async function startServer({bundleDir, publicDir, fontsDir, videoDir, ffmpeg}) {
  const videos = new Map();
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = decodeURIComponent(url.pathname);
      if (path === '/' || path === '/index.html') return sendFile(res, join(bundleDir, 'index.html'));
      if (path.startsWith('/public/')) return sendFile(res, inside(publicDir, path.slice('/public/'.length)));
      if (path === '/__fonts/css2') return await fontCss(res, url.search);
      if (path.startsWith('/__fonts/file/')) return sendFile(res, inside(fontsDir, path.slice('/__fonts/file/'.length)));
      if (path.startsWith('/__fonts/lib/')) return sendFile(res, inside(LIB, path.slice('/__fonts/lib/'.length)));
      if (path === '/__video') {
        if (!ffmpeg) return send(res, 500, 'ffmpeg is needed to show video files');
        const src = url.searchParams.get('src') || '';
        const fps = Number(url.searchParams.get('fps')) || 30;
        const t = Math.max(0, Number(url.searchParams.get('t')) || 0);
        const local = src.startsWith('/public/') ? inside(publicDir, decodeURIComponent(src.slice('/public/'.length))) : null;
        if (!local && OFFLINE) return send(res, 404, `This build does not use the network: copy ${src} into public/`);
        const source = local;
        if (!source || (local && !existsSync(local))) return send(res, 404, `Video not found: ${src}`);
        const {dir, count} = await videoFrames(ffmpeg, source, fps, videoDir, videos);
        const k = Math.min(count, Math.max(1, Math.floor(t * fps + 1e-6) + 1));
        return sendFile(res, join(dir, `${String(k).padStart(6, '0')}.jpg`));
      }
      return sendFile(res, inside(bundleDir, path.slice(1)));
    } catch (e) {
      send(res, 500, String((e && e.message) || e));
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(() => r()))};
}
