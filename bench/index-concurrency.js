'use strict';

const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const main = async () => {
  const browser = process.argv[2];
  if (!['firefox', 'google-chrome'].includes(browser)) {
    throw new Error('Pass firefox or google-chrome');
  }
  const files = new Map();
  for (const path of ['/bench/index-concurrency.html', '/globalstorage.mjs']) {
    files.set(path, await readFile(join(__dirname, '..', path)));
  }
  const metautil = require.resolve('metautil/metautil.mjs');
  files.set('/metautil.js', await readFile(metautil));
  const finished = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    const pathname = req.url.split('?')[0];
    if (req.method === 'POST' && pathname === '/result') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.end('ok');
      finished.resolve(JSON.parse(Buffer.concat(chunks)));
      return;
    }
    const body = files.get(pathname);
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    const type = pathname.endsWith('.html') ? 'text/html' : 'text/javascript';
    res.writeHead(200, { 'Content-Type': type }).end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const profile = await mkdtemp(join(tmpdir(), 'gs-index-browser-'));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/bench/index-concurrency.html?report`;
  const args =
    browser === 'firefox'
      ? ['-headless', '-no-remote', '-profile', profile]
      : [
          '--headless',
          '--disable-gpu',
          '--disable-dev-shm-usage',
          '--disable-extensions',
          '--no-first-run',
          `--user-data-dir=${profile}`,
        ];
  const proc = spawn(browser, [...args, url], { stdio: 'ignore' });
  const exited = once(proc, 'exit');
  proc.on('error', finished.reject);
  const deadline = setTimeout(
    () => finished.reject(new Error('Browser index fixture timed out')),
    90000,
  );
  try {
    const outcome = await Promise.race([
      finished.promise,
      exited.then(([code]) => {
        throw new Error(`${browser} exited early (${code})`);
      }),
    ]);
    console.log(JSON.stringify({ browser, ...outcome }));
    if (outcome.error) process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
    proc.kill();
    await exited.catch(() => {});
    server.closeAllConnections();
    server.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
