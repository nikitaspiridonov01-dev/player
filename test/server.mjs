import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.m3u8': 'application/vnd.apple.mpegurl',
  '.mpd': 'application/dash+xml', '.mp4': 'video/mp4', '.webm': 'video/webm', '.ts': 'video/mp2t', '.css': 'text/css',
};

/** Static server for the fixtures. `/__hits` returns how many times each path was requested. */
export function startServer(port = 0) {
  const hits = {};
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/__hits') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify(hits));
        return;
      }
      let p = path.normalize(path.join(ROOT, decodeURIComponent(url.pathname)));
      if (!p.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
      if (p.endsWith(path.sep) || (await stat(p)).isDirectory()) p = path.join(p, 'index.html');
      const data = await readFile(p);
      hits[url.pathname] = (hits[url.pathname] || 0) + 1;
      const headers = { 'content-type': TYPES[path.extname(p)] || 'application/octet-stream', 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'accept-ranges': 'bytes' };
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (range && data.length) {
        const start = range[1] ? Math.min(parseInt(range[1], 10), data.length - 1) : 0;
        const end = range[2] ? Math.min(parseInt(range[2], 10), data.length - 1) : data.length - 1;
        res.writeHead(206, Object.assign(headers, { 'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 }));
        res.end(data.subarray(start, end + 1));
        return;
      }
      res.writeHead(200, Object.assign(headers, { 'content-length': data.length }));
      res.end(data);
    } catch (e) {
      res.writeHead(404); res.end('not found');
    }
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, hits, port: server.address().port, origin: `http://127.0.0.1:${server.address().port}` })));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { origin } = await startServer(Number(process.env.PORT) || 8099);
  console.log('serving test fixtures at', origin);
}
