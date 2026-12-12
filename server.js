// Минимальный статический сервер без зависимостей: node server.js
// ES-модули не работают с file://, поэтому нужен хотя бы такой сервер.
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = process.env.PORT || 8080;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.pine': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
};

http
  .createServer((req, res) => {
    let p;
    try {
      p = decodeURIComponent(req.url.split('?')[0]);
    } catch {
      res.writeHead(400).end('Bad request');
      return;
    }
    // URL с декодированным NUL нельзя передавать в fs.readFile: Node выбросит
    // синхронный ERR_INVALID_ARG_VALUE и завершит процесс сервера.
    if (p.includes('\0')) {
      res.writeHead(400).end('Bad request');
      return;
    }
    if (p === '/') p = '/index.html';
    const file = path.normalize(path.join(ROOT, p));
    const rel = path.relative(ROOT, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    if (!TYPES[path.extname(file).toLowerCase()]) {
      res.writeHead(404).end('Not found');
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404).end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] });
      res.end(data);
    });
  })
  .listen(PORT, () => console.log(`Trade Analyzer: http://localhost:${PORT}`));

