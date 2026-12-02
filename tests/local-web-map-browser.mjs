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

export function localMapActions(findTab) {
  const click = (tab, selector) => tab.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const choose = async (tab, id) => {
    await tab.focus();
    await tab.evaluate(`(() => {
      const select = document.querySelector('#gis-map-publication');
      select.value = ${JSON.stringify(id)};
      select.dispatchEvent(new Event('change'));
    })()`);
  };
  const begin = async (tab) => {
    await tab.focus();
    await until(() => tab.evaluate('Boolean(document.querySelector("#gis-access-request"))'),
      () => 'The map did not offer to request access.');
    await click(tab, '#gis-access-request');
    const info = await until(async () => {
      const code = await tab.evaluate('document.querySelector("#gis-access-code")?.textContent');
      const url = await tab.evaluate('document.querySelector("#gis-access-link")?.href');
      return code && url && { code, url };
    }, () => 'The map did not publish its confirmation code.');
    return { ...info, site: await findTab(info.url) };
  };
  const signInBrowser = async (site, address, password) => {
    const login = 'form[action="/api/auth/sign-in/email"]';
    await until(() => site.evaluate(`Boolean(document.querySelector('${login}'))`),
      () => 'The confirmation site did not ask for login.');
    await site.evaluate(`(() => {
      const form = document.querySelector('${login}');
      form.elements.namedItem('email').value = ${JSON.stringify(address)};
      form.elements.namedItem('password').value = ${JSON.stringify(password)};
      form.requestSubmit();
    })()`);
  };
  const sameCode = (request) => until(() => request.site.evaluate(
    `document.querySelector('#gis-approval-code')?.textContent === ${JSON.stringify(request.code)}`),
  () => 'The map and GIS Platform showed different confirmation codes.');
  return { begin, choose, click, sameCode, signInBrowser };
}

export async function inspectLocalWebMap({ html, gateway, results, name = 'public-web-map', color, interact }) {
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
    const list = 'http://127.0.0.1:' + port + '/json';
    const browserTarget = await (await fetch(list + '/version')).json();
    socket = new WebSocket(browserTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    let id = 0;
    const calls = new Map();
    const observed = new Map();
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
      const { id, result, error, method, params, sessionId } = JSON.parse(data);
      if (id) {
        const call = calls.get(id);
        calls.delete(id);
        clearTimeout(call?.timer);
        if (error) call?.reject(new Error(error.message));
        else call?.resolve(result);
      } else if (method === 'Network.responseReceived' && params.response.url.startsWith(gateway + '/')) {
        const { url, status } = params.response;
        observed.get(sessionId)?.responses.push({ path: new URL(url).pathname, status });
      } else if (method === 'Network.loadingFailed') {
        const page = observed.get(sessionId);
        const request = page?.requests.get(sessionId + ':' + params.requestId);
        if (request?.path) page.errors.push({ path: request.path, error: params.errorText,
          reason: params.blockedReason ?? params.corsErrorStatus?.corsError });
      } else if (method === 'Network.requestWillBeSent' || method === 'Network.requestWillBeSentExtraInfo') {
        const page = observed.get(sessionId);
        if (!page) return;
        const key = sessionId + ':' + params.requestId;
        const request = page.requests.get(key) ?? {};
        if (method === 'Network.requestWillBeSent' && params.request.url.startsWith(gateway + '/')) {
          request.path = new URL(params.request.url).pathname;
          request.method = params.request.method;
        } else if (method === 'Network.requestWillBeSentExtraInfo') {
          const names = Object.keys(params.headers).map((header) => header.toLowerCase());
          request.authorization = names.includes('authorization');
          request.cookie = names.includes('cookie');
        }
        page.requests.set(key, request);
      } else if (method === 'Target.attachedToTarget' && observed.has(sessionId)) {
        observed.set(params.sessionId, observed.get(sessionId));
        void command('Network.enable', {}, params.sessionId)
          .then(() => command('Runtime.runIfWaitingForDebugger', {}, params.sessionId))
          .catch((error) => { instrumentationErrors.push(error.message); });
      }
    });
    async function connect(targetId) {
      const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
      const responses = [];
      const requests = new Map();
      const errors = [];
      observed.set(sessionId, { responses, requests, errors });
      await command('Network.enable', {}, sessionId);
      await command('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
      return {
        responses,
        errors,
        get requests() {
          return [...requests.values()].filter(({ path }) => path);
        },
        async evaluate(expression, awaitPromise = false) {
          const { result, exceptionDetails } = await command('Runtime.evaluate',
            { expression, awaitPromise, returnByValue: true, userGesture: true }, sessionId);
          assert.equal(exceptionDetails, undefined, 'Chrome could not evaluate test interaction.');
          return result.value;
        },
        async navigate(url) {
          assert.equal((await command('Page.navigate', { url }, sessionId)).errorText, undefined);
        },
        reload: () => command('Page.reload', {}, sessionId),
        async clickMapCenter() {
          const point = await this.evaluate(`(() => {
            const { x, y, width, height } = document.querySelector('canvas').getBoundingClientRect();
            return { x: x + width / 2, y: y + height / 2 };
          })()`);
          await command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point }, sessionId);
          await command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point }, sessionId);
        },
        async zoomIn() {
          await this.evaluate('document.querySelector("canvas").focus()');
          const key = { key: '+', code: 'Equal', windowsVirtualKeyCode: 187, modifiers: 8 };
          await command('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key }, sessionId);
          await command('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, sessionId);
        },
        focus: () => command('Page.bringToFront', {}, sessionId),
        close: () => command('Target.closeTarget', { targetId }),
        capture: () => command('Page.captureScreenshot', {}, sessionId),
      };
    }
    async function open(url, browserContextId) {
      const { targetId } = await command('Target.createTarget', { url: 'about:blank', browserContextId });
      const tab = await connect(targetId);
      await tab.navigate(url);
      return tab;
    }
    const targets = async () => (await command('Target.getTargets')).targetInfos;
    const findTab = async (url) => {
      const target = await until(async () => (await targets()).find((target) => target.url === url),
        () => 'The GIS Platform confirmation tab did not open.');
      return connect(target.targetId);
    };
    const mainTab = await open(url);
    if (interact) await interact({ tab: mainTab, findTab, until, openMap: (context) => open(url, context),
      newContext: async () => (await command('Target.createBrowserContext')).browserContextId });
    const { evaluate, responses } = mainTab;
    let page;
    await until(async () => {
      page = await evaluate(`({ protocol: location.protocol, canvas: Boolean(document.querySelector('canvas')),
        ready: document.querySelector('#gis-map-status')?.hidden,
        message: document.querySelector('#gis-map-status')?.textContent })`);
      return page.protocol === 'file:' && page.canvas && page.ready;
    }, () => JSON.stringify({ page, responses, errors: mainTab.errors, instrumentationErrors }));
    const { data } = await mainTab.capture();
    const screenshot = Buffer.from(data, 'base64');
    await writeFile(join(results, name + '.png'), screenshot);
    const pixels = PNG.sync.read(screenshot).data;
    const rendered = pixels.some((channel, index) => index % 4 === 0 && channel === color[0] &&
      pixels[index + 1] === color[1] && pixels[index + 2] === color[2]);
    const evidence = { protocol: page.protocol, rendered, responses, requests: mainTab.requests };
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
