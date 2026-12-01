import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';

async function until(read, message) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const result = await read();
    if (result) return result;
    await delay(250);
  }
  assert.fail(message());
}

export async function inspectLocalWebMap({ html, gateway, results, name = 'public-web-map', color }) {
  const file = join(results, name + '.html');
  await writeFile(file, html);
  const url = pathToFileURL(file).href;
  const profile = resolve(results, name + '-profile');
  const browser = spawn(process.env.GIS_TEST_CHROME, [
    '--headless=new', '--no-first-run', '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader',
    '--remote-debugging-port=0', '--force-device-scale-factor=1', '--window-size=640,480',
    '--user-data-dir=' + profile, 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let browserLog = '';
  browser.stderr.on('data', (data) => { browserLog += data; });
  browser.on('error', (error) => { browserLog += error.message; });
  let socket;
  try {
    const port = await until(async () => {
      try {
        return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }, () => 'Chrome did not start its debugging listener.');
    const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    socket = new WebSocket(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    let id = 0;
    const calls = new Map();
    const responses = [];
    const instrumentationErrors = [];
    function command(method, params, sessionId) {
      return new Promise((resolve, reject) => {
        const commandId = ++id;
        const timer = setTimeout(() => {
          if (calls.delete(commandId)) reject(new Error('Chrome did not answer ' + method));
        }, 10_000);
        calls.set(commandId, { resolve, reject, timer });
        socket.send(JSON.stringify({ id: commandId, method, params, sessionId }));
      });
    }
    socket.addEventListener('message', ({ data }) => {
      const { id, result, error, method, params } = JSON.parse(data);
      if (id) {
        const call = calls.get(id);
        calls.delete(id);
        clearTimeout(call?.timer);
        if (error) call?.reject(new Error(error.message));
        else call?.resolve(result);
      } else if (method === 'Network.responseReceived' && params.response.url.startsWith(gateway + '/')) {
        const { url, status } = params.response;
        responses.push({ path: new URL(url).pathname, status });
      } else if (method === 'Target.attachedToTarget') {
        void command('Network.enable', {}, params.sessionId)
          .then(() => command('Runtime.runIfWaitingForDebugger', {}, params.sessionId))
          .catch((error) => { instrumentationErrors.push(error.message); });
      }
    });
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await command('Runtime.evaluate', { expression, returnByValue: true });
      assert.equal(exceptionDetails, undefined, result.description);
      return result.value;
    };
    await command('Network.enable');
    await command('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    assert.equal((await command('Page.navigate', { url })).errorText, undefined);
    let page;
    await until(async () => {
      page = await evaluate(`({ protocol: location.protocol, canvas: Boolean(document.querySelector('canvas')),
        ready: document.querySelector('#gis-map-status')?.hidden,
        message: document.querySelector('#gis-map-status')?.textContent })`);
      return page.protocol === 'file:' && page.canvas && page.ready;
    }, () => JSON.stringify({ page, responses, instrumentationErrors }));
    const { data } = await command('Page.captureScreenshot');
    const screenshot = Buffer.from(data, 'base64');
    await writeFile(join(results, name + '.png'), screenshot);
    const pixels = PNG.sync.read(screenshot).data;
    const rendered = pixels.some((channel, index) => index % 4 === 0 && channel === color[0] &&
      pixels[index + 1] === color[1] && pixels[index + 2] === color[2]);
    const evidence = { protocol: page.protocol, rendered, responses };
    await writeFile(join(results, name + '.json'), JSON.stringify(evidence));
    return evidence;
  } catch (error) {
    browserLog += '\n' + error.message + '\n';
    throw error;
  } finally {
    socket?.close();
    browser.kill();
    browser.stderr.destroy();
    await writeFile(join(results, name + '.log'), browserLog);
  }
}
