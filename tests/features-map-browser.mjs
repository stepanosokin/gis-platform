import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function waitFor(read, description) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  assert.fail(description);
}

export async function inspectFeaturesMaps({ gateway, results, pages }) {
  await mkdir(results, { recursive: true });
  const profile = resolve(results, 'chrome-profile');
  const browser = spawn(process.env.GIS_TEST_CHROME, [
    '--headless=new', '--no-first-run', '--remote-debugging-port=0', '--window-size=1280,900',
    '--user-data-dir=' + profile, 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  let socket;
  try {
    const port = await waitFor(async () => {
      try {
        return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0];
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }, 'Chrome debugging endpoint did not start');
    const [page] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    let id = 0;
    const pending = new Map();
    function command(method, params = {}) {
      return new Promise((resolve, reject) => {
        const key = ++id;
        const timeout = setTimeout(() => {
          pending.delete(key);
          reject(new Error(`Chrome did not answer ${method}`));
        }, 10_000);
        pending.set(key, { resolve, reject, timeout });
        socket.send(JSON.stringify({ id: key, method, params }));
      });
    }
    // Keep the browser check independent of the public tile server.
    const tiles = [];
    socket.addEventListener('message', ({ data }) => {
      const { id, result, error, method, params } = JSON.parse(data);
      if (id) {
        const call = pending.get(id);
        if (!call) return;
        pending.delete(id);
        clearTimeout(call.timeout);
        if (error) call.reject(new Error(error.message));
        else call.resolve(result);
        return;
      }
      if (method !== 'Fetch.requestPaused') return;
      const headers = new Headers(params.request.headers);
      tiles.push({ path: new URL(params.request.url).pathname, referrer: headers.get('referer'),
        hasCredentials: headers.has('cookie') || headers.has('authorization') });
      void command('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    });
    await command('Fetch.enable', { patterns: [{ urlPattern: 'https://tile.openstreetmap.org/*' }] });
    await command('Page.enable');
    const evidence = [];
    for (const { path, shape, cookie, expectedTile } of pages) {
      if (cookie) {
        const separator = cookie.indexOf('=');
        const { success } = await command('Network.setCookie', {
          url: gateway, name: cookie.slice(0, separator), value: cookie.slice(separator + 1), httpOnly: true,
        });
        assert.ok(success, 'Chrome could not set the test session');
      }
      const url = new URL(path, gateway).href;
      const firstTile = tiles.length;
      const { errorText } = await command('Page.navigate', { url });
      assert.equal(errorText, undefined, path);
      const rendered = await waitFor(async () => {
        const { result } = await command('Runtime.evaluate', { returnByValue: true, expression: `(() => {
          if (location.href !== ${JSON.stringify(url)}) return false;
          const map = document.querySelector('.leaflet-container');
          const shapes = Array.from(map?.querySelectorAll(${JSON.stringify(shape)}) ?? []);
          if (shapes.length !== 1 || !shapes.every((shape) => shape.getClientRects().length &&
              (!(shape instanceof HTMLImageElement) || shape.naturalWidth))) return false;
          return !!map.querySelector('.leaflet-control-attribution a[href*="openstreetmap.org"]');
        })()` });
        return result.value && tiles.length > firstTile;
      }, `No visible Leaflet geometry and tile request on ${path}`);
      assert.ok(rendered);
      if (expectedTile) {
        await waitFor(() => tiles.slice(firstTile).some(({ path }) => path === expectedTile),
          `Wrong map location on ${path}`);
      }
      assert.ok(tiles.slice(firstTile).every(({ referrer, hasCredentials }) =>
        !hasCredentials && (!referrer || referrer === new URL('/', gateway).href)), path);
      evidence.push({ path, rendered, tileRequests: tiles.length - firstTile });
    }
    await writeFile(join(results, 'features-map.json'), JSON.stringify(evidence, null, 2));
  } finally {
    socket?.close();
    browser.kill();
  }
}
