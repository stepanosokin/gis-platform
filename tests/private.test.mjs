import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import dns from 'node:dns';
import { EventEmitter, once } from 'node:events';
import { access, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import https from 'node:https';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import express from 'express';
import { parse, stringify } from 'yaml';
import { auth, cookieFrom, emailLink, register, request, session, signIn } from './access-client.mjs';
import { inspectFeaturesMaps } from './features-map-browser.mjs';
import { assertLandingOpenApi, assertLandingPublication } from './platform-landing.mjs';
import { connectMcp, connectModernMcp, mcpInitialize, mcpRequest, mcpVersion,
  modernMcpRequest, responseMessage } from './mcp-client.mjs';
import { McpOAuthReauthorizationError, McpOAuthUnavailableError, openMcpOAuthSession,
  startMcpAuthorization } from '../dist/mcp-oauth-client.js';
import { mountMcpAuthorization } from '../dist/mcp-oauth.js';

const gateway = process.env.GIS_TEST_PUBLIC_URL;
const privateCollection = '/pygeoapi/features/collections/private-places';
const items = `${privateCollection}/items/central?f=json`;
const publicItems = '/pygeoapi/features/collections/places/items/central?f=json';
const password = 'private-password-16';
const callback = 'http://127.0.0.1:8765/callback';
const codexMetadata = 'https://chatgpt.com/oauth/codex/client.json';
const openCodeMetadata = 'https://opencode.ai/oauth/opencode/client.json';

test('MCP OAuth advertises the deployed issuer and exact resource through the public gateway', async () => {
  const resourceResponse = await request('/.well-known/oauth-protected-resource/mcp');
  assert.equal(resourceResponse.status, 200);
  const resource = await resourceResponse.json();
  assert.equal(resource.resource, `${gateway}/mcp`);
  assert.deepEqual(resource.authorization_servers, [gateway]);
  const metadataResponse = await request('/.well-known/oauth-authorization-server');
  assert.equal(metadataResponse.status, 200);
  const metadata = await metadataResponse.json();
  assert.equal(metadata.issuer, gateway);
  assert.equal(metadata.authorization_endpoint, `${gateway}/account/oauth/authorize`);
  assert.equal(metadata.token_endpoint, `${gateway}/api/auth/oauth/token`);
  assert.equal(metadata.revocation_endpoint, `${gateway}/api/auth/oauth/revoke`);
  assert.deepEqual(metadata.grant_types_supported, ['authorization_code', 'refresh_token', 'urn:gis:oauth:publication-exchange']);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.equal(metadata.authorization_response_iss_parameter_supported, true);
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.equal((await request('/internal/mcp/identity')).status, 404);
});

async function authorizeMcp(authorizationUrl, cookie, overrides = {}, origin = gateway) {
  const url = new URL(authorizationUrl);
  const parameters = new URLSearchParams(url.search);
  for (const [name, value] of Object.entries({ decision: 'allow', ...overrides })) parameters.set(name, value);
  return request(url.pathname, {
    method: 'POST', redirect: 'manual', headers: { Origin: origin, Cookie: cookie },
    body: parameters,
  });
}

const describeCall = (publication_id) => ({ name: 'describe_publication', arguments: { publication_id } });

async function mcpGrant(email) {
  await register(email, password);
  const cookie = await signIn(email, password);
  return mcpConsent(cookie);
}

async function mcpConsent(cookie) {
  const flow = await startMcpAuthorization(`${gateway}/mcp`, callback);
  const accepted = await authorizeMcp(flow.authorizationUrl, cookie);
  assert.equal(accepted.status, 303);
  return flow.exchange(accepted.headers.get('Location'));
}

test('MCP OAuth dynamically registers a client and binds its authorization to the registered callback', async () => {
  const discovery = await (await request('/.well-known/oauth-authorization-server')).json();
  assert.equal(discovery.registration_endpoint, `${gateway}/api/auth/oauth/register`);
  const redirect = 'https://connector.example.test/oauth/callback';
  const registerClient = (redirect_uri) => request(discovery.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Catalog connector', redirect_uris: [redirect_uri],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      token_endpoint_auth_method: 'none' }),
  });
  const invalid = await registerClient('http://connector.example.test/oauth/callback');
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, 'invalid_redirect_uri');
  const registered = await registerClient(redirect);
  assert.equal(registered.status, 201);
  const client = await registered.json();
  assert.ok(client.client_id);
  assert.deepEqual(client.redirect_uris, [redirect]);
  const second = await registerClient(redirect);
  assert.equal(second.status, 201);
  const otherClient = await second.json();
  assert.notEqual(otherClient.client_id, client.client_id);

  const email = 'dynamic-mcp@example.test';
  await register(email, password);
  const cookie = await signIn(email, password);
  const verifier = randomBytes(32).toString('base64url');
  const resource = `${gateway}/mcp`;
  const url = new URL(discovery.authorization_endpoint);
  url.search = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirect, response_type: 'code',
    resource, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
  const wrongCallback = await authorizeMcp(url, cookie, { redirect_uri: redirect + '/other' });
  assert.equal(wrongCallback.status, 400);
  assert.equal(wrongCallback.headers.get('Location'), null);
  const approved = await authorizeMcp(url, cookie);
  assert.equal(approved.status, 303);
  const returned = new URL(approved.headers.get('Location'));
  assert.equal(returned.searchParams.get('iss'), gateway);
  const exchange = (clientId) => request(discovery.token_endpoint, { method: 'POST', body: new URLSearchParams({
    client_id: clientId, redirect_uri: redirect, resource, grant_type: 'authorization_code',
    code: returned.searchParams.get('code'), code_verifier: verifier,
  }) });
  const wrongClient = await exchange(otherClient.client_id);
  assert.equal(wrongClient.status, 400);
  assert.equal((await wrongClient.json()).error, 'invalid_grant');
  const approvedClient = await exchange(client.client_id);
  assert.equal(approvedClient.status, 200);
  await assertMcpStatus((await approvedClient.json()).access_token, 200);
});

test('MCP OAuth grants separate publication API access after explicit browser consent', async () => {
  const email = 'publication-exchange@example.test';
  await register(email, password);
  const cookie = await signIn(email, password);
  cli(['access', 'grant', 'private-places', '--email', email]);

  const old = await mcpConsent(cookie);
  const verifier = randomBytes(32).toString('base64url');
  const challenge = tokenDigest(verifier);
  const offer = (accessToken, modern = true) => (modern
    ? Promise.resolve(connectModernMcp(gateway, bearer(accessToken).headers))
    : connectMcp(gateway, bearer(accessToken).headers)).then((mcp) =>
    mcp('tools/call', { name: 'request_login', arguments: { challenge } }));
  async function catalogStatus(accessToken, status) {
    const response = await modernMcpRequest(gateway, 'tools/call', {
      params: { name: 'list_publications' }, headers: bearer(accessToken).headers,
    });
    assert.equal(response.status, status);
    if (status === 401) {
      assert.match(response.headers.get('WWW-Authenticate'), /error="invalid_token"/);
      await response.body?.cancel();
    } else {
      const { result } = JSON.parse(await responseMessage(response));
      assert.ok(result.structuredContent.publications.some(({ id }) => id === 'private-places'));
    }
  }
  assert.equal((await offer(old.access_token)).structuredContent?.status, 'publication_consent_required');

  const flow = await startMcpAuthorization(`${gateway}/mcp`, callback);
  const anonymousConsent = await request(flow.authorizationUrl);
  assert.equal(anonymousConsent.status, 200);
  const anonymousConsentHtml = await anonymousConsent.text();
  assert.match(anonymousConsentHtml, /href="\/">На главную<\/a>/);
  assert.match(anonymousConsentHtml, /data-next="\/account\/oauth\/authorize\?/);
  const consent = await request(flow.authorizationUrl, { headers: { Cookie: cookie } });
  const consentHtml = await consent.text();
  assert.match(consentHtml, /HTTP API/);
  assert.match(consentHtml, /href="\/">На главную<\/a>/);
  assert.doesNotMatch(consentHtml, /Вход выполнен как|>Выйти<\/button>|href="\/account\/(?:profile|login|register)/);
  const approved = await authorizeMcp(flow.authorizationUrl, cookie, { decision: 'allow_publications' });
  assert.equal(approved.status, 303);
  const initial = await flow.exchange(approved.headers.get('location'));

  const result = await offer(initial.access_token, false);
  const prepared = result.structuredContent;
  assert.equal(prepared.status, 'publication_exchange_ready');
  assert.equal(prepared.resource, `${gateway}/publication-api`);
  assert.equal(prepared.token_endpoint, `${gateway}/api/auth/oauth/token`);
  assert.equal(prepared.reader_url, `${gateway}/mcp/publication-reader.mjs`);
  for (const secret of [initial.access_token, initial.refresh_token, verifier]) {
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
  const redeem = (code, overrides = {}) => request('/api/auth/oauth/token', {
    method: 'POST', body: new URLSearchParams({
      grant_type: 'urn:gis:oauth:publication-exchange', code, code_verifier: verifier,
      resource: prepared.resource, client_id: prepared.client_id, ...overrides,
    }),
  });
  for (const overrides of [
    { resource: `${gateway}/mcp` },
    { client_id: codexMetadata },
    { code_verifier: randomBytes(32).toString('base64url') },
  ]) {
    assert.equal((await redeem(prepared.code, overrides)).status, 400);
  }
  const responses = await Promise.all([redeem(prepared.code), redeem(prepared.code)]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 400]);
  const tokenResponse = responses.find(({ ok }) => ok);
  assert.equal(tokenResponse.headers.get('cache-control'), 'no-store');
  const { access_token: apiToken, scope } = await tokenResponse.json();
  assert.equal(scope, 'publication:read');
  assert.ok(typeof apiToken === 'string' && apiToken !== initial.access_token);
  assert.equal((await request(items, bearer(initial.access_token))).status, 401);
  await catalogStatus(apiToken, 401);
  const schema = () => request('/pygeoapi/features/openapi?f=json', bearer(apiToken));
  const hasPrivate = async () => Object.keys((await (await schema()).json()).paths)
    .some((path) => path.startsWith('/collections/private-places/'));
  assert.equal(await hasPrivate(), true);
  assert.equal((await (await request(items, bearer(apiToken))).json()).id, 'central');

  const asset = await request(prepared.reader_url);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /^text\/plain/);
  const readerFile = join(process.env.GIS_TEST_RESULTS, 'publication-reader.mjs');
  await writeFile(readerFile, await asset.text());
  const reader = (...args) => {
    const invocation = spawnSync(process.execPath, [readerFile, ...args], { encoding: 'utf8', windowsHide: true });
    assert.ifError(invocation.error);
    assert.equal(invocation.status, 0, invocation.stderr);
    return JSON.parse(invocation.stdout);
  };
  const local = reader('prepare', gateway);
  const mcp = connectModernMcp(gateway, bearer(initial.access_token).headers);
  const helperOffer = (await mcp('tools/call', { name: 'request_login', arguments: { challenge: local.challenge } })).structuredContent;
  assert.equal(helperOffer.status, 'publication_exchange_ready');
  assert.equal(reader('read', gateway, local.slot, helperOffer.code, helperOffer.client_id, 'GET', items).id, 'central');
  const saved = reader('prepare', gateway);
  const fileOffer = (await mcp('tools/call', { name: 'request_login', arguments: { challenge: saved.challenge } })).structuredContent;
  const output = join(process.env.GIS_TEST_RESULTS, 'publication-reader-output.json');
  assert.equal(reader('read', gateway, saved.slot, fileOffer.code, fileOffer.client_id, 'GET', items, output).status, 200);
  assert.equal(JSON.parse(await readFile(output, 'utf8')).id, 'central');

  const refreshed = await refreshMcp(initial.refresh_token);
  assert.equal(refreshed.status, 200);
  const renewed = await refreshed.json();
  await catalogStatus(initial.access_token, 401);
  await catalogStatus(renewed.access_token, 200);
  assert.equal((await request(items, bearer(apiToken))).status, 200);
  const second = (await offer(renewed.access_token)).structuredContent;
  assert.equal(second.status, 'publication_exchange_ready');
  assert.equal((await redeem(second.code)).status, 200);
  await catalogStatus(renewed.access_token, 200);

  cli(['access', 'revoke', 'private-places', '--email', email]);
  assert.equal(await hasPrivate(), false);
  assert.equal((await request(items, bearer(apiToken))).status, 403);
  cli(['access', 'grant', 'private-places', '--email', email]);
  const pending = (await offer(renewed.access_token)).structuredContent;
  const revoked = await request('/api/auth/oauth/revoke', {
    method: 'POST', body: new URLSearchParams({ client_id: prepared.client_id, token: renewed.refresh_token }),
  });
  assert.equal(revoked.status, 200);
  await catalogStatus(renewed.access_token, 401);
  assert.equal((await request(items, bearer(apiToken))).status, 401);
  assert.equal((await redeem(pending.code)).status, 400);
});

test('spec 95 manual clients fixture serves a disposable closed publication', {
  skip: process.env.GIS_SPEC95_MANUAL !== '1',
}, async () => {
  const email = 'manual-spec95@example.test';
  const fixturePassword = randomBytes(18).toString('base64url');
  await register(email, fixturePassword);
  cli(['access', 'grant', 'private-places', '--email', email]);
  const directory = process.env.GIS_TEST_RESULTS;
  await writeFile(join(directory, 'spec95-ready.json'), JSON.stringify({
    mcp: `${gateway}/mcp`, email, password: fixturePassword,
    reader: `${gateway}/mcp/publication-reader.mjs`,
    openapi: gateway + '/pygeoapi/features/openapi?f=json', object: gateway + items,
  }, null, 2), { mode: 0o600 });
  const done = join(directory, 'spec95-finished');
  const deadline = Date.now() + 30 * 60_000;
  while (Date.now() < deadline) {
    if (await access(done).then(() => true, () => false)) return;
    await setTimeout(1000);
  }
  assert.fail('Manual acceptance timed out before the operator reported outcomes for both clients.');
});

test('a shared catalog URL uses the recipient’s current HTTP permissions', async () => {
  const publication = 'private-places';
  const sender = 'catalog-link-sender@example.test';
  const senderToken = (await mcpGrant(sender)).access_token;
  cli(['access', 'grant', publication, '--email', sender]);
  const recipient = 'catalog-link-recipient@example.test';
  await register(recipient, password);
  const cookie = await signIn(recipient, password);
  const personal = (await createToken(cookie, 'Shared publication')).secret;
  const senderHeaders = bearer(senderToken).headers;
  const descriptions = await Promise.all([
    await connectMcp(gateway, senderHeaders),
    connectModernMcp(gateway, senderHeaders),
  ].map((mcp) => mcp('tools/call', describeCall(publication))));
  for (const description of descriptions) {
    assert.equal(description.structuredContent.url, gateway + privateCollection);
    for (const secret of [senderToken, personal, cookie]) assert.ok(!JSON.stringify(description).includes(secret));
  }
  const link = descriptions[0].structuredContent.url + '/items/central?f=json';
  const credentials = [{ headers: { Cookie: cookie } }, bearer(personal)];
  for (const authorization of credentials) assert.equal((await request(link, authorization)).status, 403);
  cli(['access', 'grant', publication, '--email', recipient]);
  for (const authorization of credentials) assert.equal((await (await request(link, authorization)).json()).id, 'central');
  cli(['access', 'revoke', publication, '--email', recipient]);
  for (const authorization of credentials) assert.equal((await request(link, authorization)).status, 403);
});

function refreshMcp(token, fields = {}) {
  return request('/api/auth/oauth/token', { method: 'POST', body: new URLSearchParams({
    client_id: 'gis-platform-local', resource: `${gateway}/mcp`, grant_type: 'refresh_token', refresh_token: token, ...fields,
  }) });
}

function readWithMcpToken(token, modern, publication = 'registered-places') {
  return (modern ? modernMcpRequest : mcpRequest)(gateway, 'tools/call', {
    id: 7, version: modern ? '2026-07-28' : mcpVersion, params: describeCall(publication), headers: bearer(token).headers,
  });
}

async function assertMcpStatus(token, status, publication) {
  for (const modern of [false, true]) {
    const response = await readWithMcpToken(token, modern, publication);
    assert.equal(response.status, status);
    if (status === 401) {
      assert.match(response.headers.get('WWW-Authenticate'), /error="invalid_token"/);
      await response.body?.cancel();
    } else {
      assert.equal(JSON.parse(await responseMessage(response)).result.structuredContent.id, publication ?? 'registered-places');
    }
  }
}

function metadataResponse(onResponse, document, headers = {}) {
  const response = Readable.from([Buffer.from(JSON.stringify(document))]);
  response.statusCode = 200;
  response.headers = { 'content-type': 'application/json', ...headers };
  onResponse(response);
  return response;
}

test('MCP OAuth validates the identity and callback policy in each CIMD document', async (t) => {
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const resource = `${origin}/mcp`;
  mountMcpAuthorization(app, undefined, { resource, secret: 'unused', registrationEnabled: false, revocation: false,
    readSession: async () => undefined,
  });
  const metadata = (id, redirects) => ({ client_id: id, client_name: 'Local test client',
    token_endpoint_auth_method: 'none', redirect_uris: redirects });
  const load = t.mock.method(https, 'get', (_url, _options, onResponse) => metadataResponse(onResponse,
    metadata(codexMetadata, ['http://127.0.0.1/mcp/oauth/callback'])));
  async function check(id, redirect, status, title) {
    const url = new URL('/account/oauth/authorize', origin);
    url.search = new URLSearchParams({ client_id: id, redirect_uri: redirect, response_type: 'code', resource,
      code_challenge_method: 'S256', code_challenge: 'A'.repeat(43) });
    const response = await fetch(url, { redirect: 'manual' });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('Location'), null);
    assert.ok((await response.text()).includes(title));
  }
  await check('https://127.0.0.1/unknown', callback, 400, 'Invalid OAuth client or callback');
  assert.equal(load.mock.callCount(), 0);
  await check(codexMetadata, callback, 200, 'Sign in to authorize MCP');
  await check(codexMetadata, 'http://localhost:55002/callback', 200, 'Sign in to authorize MCP');
  await check(codexMetadata, 'http://127.0.0.1:55003/mcp/oauth/callback', 400, 'Invalid OAuth client or callback');
  assert.equal(load.mock.callCount(), 0);
  await check(openCodeMetadata, 'http://127.0.0.1:55003/mcp/oauth/callback', 503, 'MCP client metadata is unavailable');
  load.mock.mockImplementation((_url, _options, onResponse) => metadataResponse(onResponse,
    metadata(openCodeMetadata, ['http://127.0.0.1/mcp/oauth/callback', 'not-a-uri'])));
  await check(openCodeMetadata, 'http://127.0.0.1:55003/mcp/oauth/callback', 503, 'MCP client metadata is unavailable');
  load.mock.mockImplementation((_url, _options, onResponse) => metadataResponse(onResponse,
    metadata(openCodeMetadata, ['http://127.0.0.1/mcp/oauth/callback']),
    { 'cache-control': 'max-age=300' }));
  await check(openCodeMetadata, 'http://127.0.0.1:55003/mcp/oauth/callback', 200, 'Sign in to authorize MCP');
  await check(openCodeMetadata, 'http://127.0.0.1:55004/mcp/oauth/callback', 200, 'Sign in to authorize MCP');
  assert.equal(load.mock.callCount(), 3);
});

function blockChatGptMetadataHost(t) {
  const hosts = compose('exec', '-T', 'access', 'cat', '/etc/hosts');
  const setHosts = (contents) => compose('exec', '-T', 'access', 'node', '-e',
    "require('node:fs').writeFileSync('/etc/hosts', process.argv[1])", contents);
  setHosts(`${hosts}\n127.0.0.1 chatgpt.com\n`);
  t.after(() => setHosts(`${hosts}\n`));
}

test('MCP OAuth opens ChatGPT sign-in when its metadata host is unavailable', async (t) => {
  blockChatGptMetadataHost(t);
  const url = new URL('/account/oauth/authorize', gateway);
  const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
  url.search = new URLSearchParams({ client_id: 'https://chatgpt.com/oauth/client.json', redirect_uri: redirect,
    response_type: 'code', resource: `${gateway}/mcp`, code_challenge_method: 'S256', code_challenge: 'A'.repeat(43) });
  const accepted = await request(url, { redirect: 'manual' });
  assert.equal(accepted.status, 200);
  assert.match(await accepted.text(), /Sign in to authorize MCP/);

  url.searchParams.set('redirect_uri', redirect + '/other');
  const rejected = await request(url, { redirect: 'manual' });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.headers.get('Location'), null);
});

test('MCP OAuth accepts documented callback ports and binds grants to the CIMD client', async (t) => {
  blockChatGptMetadataHost(t);

  const email = 'mcp-cimd@example.test';
  await register(email, password);
  const cookie = await signIn(email, password);
  const resource = `${gateway}/mcp`;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const codexCallbacks = [
    [codexMetadata, openCodeMetadata, 'http://127.0.0.1:51839/callback'],
    [codexMetadata, openCodeMetadata, 'http://localhost:53805/callback'],
  ];
  const openCodeCallbacks = [
    [openCodeMetadata, codexMetadata, 'http://127.0.0.1:61927/callback'],
    [openCodeMetadata, codexMetadata, 'http://localhost:53805/callback'],
  ];
  const callbacks = process.env.GIS_TEST_MCP_CIMD === '1' ? [...codexCallbacks, ...openCodeCallbacks] : codexCallbacks;
  for (const [clientId, otherClient, redirect] of callbacks) {
    const url = new URL('/account/oauth/authorize', gateway);
    url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code',
      resource, code_challenge_method: 'S256', code_challenge: challenge, state: 'cimd-flow' });
    const begin = await request(url);
    assert.equal(begin.status, 200);
    assert.match(await begin.text(), /Sign in to authorize MCP/);
    for (const [client_id, redirect_uri] of [
      [clientId, 'http://127.0.0.1:51839/unknown'],
      [clientId, 'http://127.0.0.1:51839/callback#fragment'],
      [clientId, 'https://example.test/callback'],
      ['https://127.0.0.1/client.json', redirect],
    ]) {
      const invalid = await authorizeMcp(url, cookie, { client_id, redirect_uri });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.headers.get('Location'), null);
      await invalid.body?.cancel();
    }
    const consent = await request(url, { headers: { Cookie: cookie } });
    assert.equal(consent.status, 200);
    assert.ok(consent.headers.get('Content-Security-Policy').includes(`form-action 'self' ${new URL(redirect).origin};`));
    await consent.body?.cancel();
    const accepted = await authorizeMcp(url, cookie);
    assert.equal(accepted.status, 303);
    const returned = new URL(accepted.headers.get('Location'));
    assert.equal(`${returned.origin}${returned.pathname}`, redirect);
    assert.equal(returned.searchParams.get('iss'), gateway);
    assert.equal(returned.searchParams.get('state'), 'cimd-flow');
    const code = returned.searchParams.get('code');
    assert.ok(code);
    const exchange = (overrides = {}) => request('/api/auth/oauth/token', { method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirect, resource, code,
      code_verifier: verifier, ...overrides,
    }) });
    for (const overrides of [{ client_id: otherClient }, { redirect_uri: redirect.replace(/:\d+\//, ':56019/') }]) {
      const invalid = await exchange(overrides);
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).error, 'invalid_grant');
    }
    const valid = await exchange();
    assert.equal(valid.status, 200);
    const pair = await valid.json();
    await assertMcpStatus(pair.access_token, 200, 'registered-places');
    const wrongRefresh = await refreshMcp(pair.refresh_token, { client_id: otherClient });
    assert.equal(wrongRefresh.status, 400);
    assert.equal((await wrongRefresh.json()).error, 'invalid_grant');
    const rightRefresh = await refreshMcp(pair.refresh_token, { client_id: clientId });
    assert.equal(rightRefresh.status, 200);
    const renewed = await rightRefresh.json();
    const revoke = (id) => request('/api/auth/oauth/revoke', { method: 'POST',
      body: new URLSearchParams({ client_id: id, token: renewed.refresh_token }),
    });
    assert.equal((await revoke(otherClient)).status, 200);
    await assertMcpStatus(renewed.access_token, 200);
    assert.equal((await revoke(clientId)).status, 200);
    await assertMcpStatus(renewed.access_token, 401);
  }
});

test('MCP OAuth accepts a public CIMD client with an exact HTTPS callback', async (t) => {
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const resource = `${origin}/mcp`;
  mountMcpAuthorization(app, undefined, { resource, registrationEnabled: false, revocation: false,
    readSession: async () => undefined,
  });
  const clientId = 'https://connector.example.test/client.json';
  const internalClientId = 'https://internal.example.test/client.json';
  const redirect = 'https://connector.example.test/oauth/callback';
  t.mock.method(dns, 'lookup', (hostname, _options, callback) => {
    const addresses = [{ address: '93.184.215.14', family: 4 }];
    if (hostname === 'internal.example.test') addresses.push({ address: '127.0.0.1', family: 4 });
    callback(null, addresses);
  });
  const load = t.mock.method(https, 'get', (url, options, onResponse) => {
    const request = new EventEmitter();
    queueMicrotask(() => options.lookup(url.hostname, { all: true }, error => {
      if (error) return request.emit('error', error);
      const document = { client_id: url.href, client_name: 'Catalog connector', redirect_uris: [redirect],
        token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'] };
      return metadataResponse(onResponse, document, { 'cache-control': 'max-age=300' });
    }));
    return request;
  });
  function authorize(id, redirectUri) {
    const url = new URL('/account/oauth/authorize', origin);
    url.search = new URLSearchParams({ client_id: id, redirect_uri: redirectUri, response_type: 'code', resource,
      code_challenge_method: 'S256', code_challenge: 'A'.repeat(43) });
    return fetch(url, { redirect: 'manual' });
  }
  const accepted = await authorize(clientId, redirect);
  assert.equal(accepted.status, 200);
  assert.match(await accepted.text(), /Sign in to authorize MCP/);
  for (const [id, callback] of [[clientId, redirect + '/other'], ['https://127.0.0.1/client.json', redirect]]) {
    const rejected = await authorize(id, callback);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.headers.get('Location'), null);
    await rejected.body?.cancel();
  }
  const rejectedDns = await authorize(internalClientId, redirect);
  assert.equal(rejectedDns.status, 503);
  assert.equal(rejectedDns.headers.get('Location'), null);
  await rejectedDns.body?.cancel();
  assert.equal(load.mock.callCount(), 2);
});

test('MCP OAuth rotates the pair and revokes the grant when a spent refresh token is presented', async () => {
  const initial = await mcpGrant('mcp-rotate@example.test');
  assert.ok(initial.refresh_token, 'The authorization exchange should return a refresh token');
  for (const [change, expected] of [
    [{ client_id: 'foreign-client' }, 'invalid_client'],
    [{ resource: gateway + '/other' }, 'invalid_target'],
    [{ scope: 'write' }, 'invalid_scope'],
  ]) {
    const invalid = await refreshMcp(initial.refresh_token, change);
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error, expected);
  }
  const refreshed = await refreshMcp(initial.refresh_token);
  assert.equal(refreshed.status, 200);
  const next = await refreshed.json();
  assert.equal(next.expires_in, 900);
  assert.ok(next.access_token !== initial.access_token && next.refresh_token !== initial.refresh_token);

  await assertMcpStatus(initial.access_token, 401);
  await assertMcpStatus(next.access_token, 200);
  assert.equal((await (await refreshMcp(initial.refresh_token)).json()).error, 'invalid_grant');
  await assertMcpStatus(next.access_token, 401);
  assert.equal((await (await refreshMcp(next.refresh_token)).json()).error, 'invalid_grant');
});

test('MCP OAuth concurrent refreshes with one token cannot leave a usable pair', async () => {
  const initial = await mcpGrant('mcp-rotate-race@example.test');
  const responses = await Promise.all([refreshMcp(initial.refresh_token), refreshMcp(initial.refresh_token)]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 400]);
  const next = await responses.find(({ ok }) => ok).json();
  assert.equal((await responses.find(({ ok }) => !ok).json()).error, 'invalid_grant');
  await assertMcpStatus(next.access_token, 401);
  assert.equal((await (await refreshMcp(next.refresh_token)).json()).error, 'invalid_grant');
});

function oauthSql(statement) {
  return compose('exec', '-T', 'postgres', 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'gis', '-d', 'gis', '-c', statement);
}

const tokenDigest = (token) => createHash('sha256').update(token).digest('base64url');

// Advance the selected grant's clock only in the temporary PostgreSQL fixture.
function ageMcpGrant(token, days) {
  oauthSql(`UPDATE mcp_oauth_grant SET authorized_at = authorized_at - interval '${days} days',
    refresh_until = refresh_until - interval '${days} days'
    WHERE id = (SELECT grant_id FROM mcp_oauth_refresh WHERE hash = '${tokenDigest(token)}')`);
}

function expireMcpAccess(token) {
  oauthSql(`UPDATE mcp_oauth_access SET expires_at = clock_timestamp() - interval '1 second' WHERE hash = '${tokenDigest(token)}'`);
}

test('MCP OAuth only extends refresh on rotation and caps the grant at 90 days from browser consent', async () => {
  const idle = await mcpGrant('mcp-idle@example.test');
  ageMcpGrant(idle.refresh_token, 29);
  await assertMcpStatus(idle.access_token, 200);
  ageMcpGrant(idle.refresh_token, 2);
  assert.equal((await (await refreshMcp(idle.refresh_token)).json()).error, 'invalid_grant');

  let current = await mcpGrant('mcp-max-age@example.test');
  for (const days of [29, 29, 29]) {
    ageMcpGrant(current.refresh_token, days);
    const rotated = await refreshMcp(current.refresh_token);
    assert.equal(rotated.status, 200);
    current = await rotated.json();
    await assertMcpStatus(current.access_token, 200);
  }
  ageMcpGrant(current.refresh_token, 4);
  assert.equal((await (await refreshMcp(current.refresh_token)).json()).error, 'invalid_grant');
});

function oauthRead(client, modern) {
  const version = modern ? '2026-07-28' : mcpVersion;
  return client.read({
    headers: {
      Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', 'MCP-Protocol-Version': version,
      ...(modern && { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'describe_publication' }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: {
      ...describeCall('registered-places'),
      ...(modern && { _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} } }),
    } }),
  });
}

test('MCP OAuth client shares one refresh across expired reads and retries each read once on both versions', async () => {
  const pair = await mcpGrant('mcp-client-refresh@example.test');
  const client = await openMcpOAuthSession(`${gateway}/mcp`, pair);
  const withoutRefresh = await openMcpOAuthSession(`${gateway}/mcp`, { ...pair, refresh_token: undefined });
  await assertMcpStatus(pair.access_token, 200);
  expireMcpAccess(pair.access_token);
  await assertMcpStatus(pair.access_token, 401);
  await assert.rejects(oauthRead(withoutRefresh, true), McpOAuthReauthorizationError);

  // A second refresh with the same token would revoke the grant instead of allowing all these reads.
  const responses = await Promise.all([false, true, false, true].map((modern) => oauthRead(client, modern)));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(await responseMessage(response)).result.structuredContent.id, 'registered-places');
  }
  assert.equal((await (await refreshMcp(pair.refresh_token)).json()).error, 'invalid_grant');
  for (const modern of [false, true]) await assert.rejects(oauthRead(client, modern), McpOAuthReauthorizationError);
});

test('MCP OAuth client treats a dropped refresh as temporary and attempts only one retry', async (t) => {
  let origin;
  let reads = 0;
  let refreshes = 0;
  let challenge = 'Bearer error="insufficient_scope"';
  let holdModernRead = false;
  const slowResponse = Promise.withResolvers();
  const authorizationServer = createServer((req, res) => {
    const json = (value) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    switch (req.url) {
      case '/.well-known/oauth-protected-resource/mcp':
        return json({ resource: origin + '/mcp', authorization_servers: [origin], scopes_supported: ['mcp:read'] });
      case '/.well-known/oauth-authorization-server':
        return json({ issuer: origin, authorization_endpoint: origin + '/authorize',
          token_endpoint: origin + '/token', code_challenge_methods_supported: ['S256'] });
      case '/token':
        refreshes++;
        if (refreshes === 1) return req.socket.destroy();
        return json({ access_token: 'rotated-access', refresh_token: 'rotated-refresh', token_type: 'Bearer', expires_in: 900 });
      case '/mcp':
        reads++;
        if (holdModernRead && req.headers['mcp-protocol-version'] === '2026-07-28') {
          slowResponse.resolve(() => res.writeHead(401, { 'WWW-Authenticate': challenge }).end());
          return;
        }
        return res.writeHead(401, { 'WWW-Authenticate': challenge }).end();
      default:
        return res.writeHead(404).end();
    }
  });
  authorizationServer.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => authorizationServer.close((error) => error ? reject(error) : resolve())));
  await once(authorizationServer, 'listening');
  origin = `http://127.0.0.1:${authorizationServer.address().port}`;
  const client = await openMcpOAuthSession(origin + '/mcp',
    { access_token: 'initial-access', refresh_token: 'initial-refresh', token_type: 'Bearer', expires_in: 900 });
  assert.equal((await oauthRead(client, true)).status, 401);
  assert.deepEqual([reads, refreshes], [1, 0]);
  challenge = 'Bearer error="invalid_token"';
  holdModernRead = true;
  const slowRead = assert.rejects(oauthRead(client, true), McpOAuthUnavailableError);
  const release401 = await slowResponse.promise;
  await assert.rejects(oauthRead(client, false), McpOAuthUnavailableError);
  release401();
  await slowRead;
  assert.deepEqual([reads, refreshes], [3, 1]);
  holdModernRead = false;
  await assert.rejects(oauthRead(client, true), McpOAuthReauthorizationError);
  assert.deepEqual([reads, refreshes], [5, 2]);
});

test('MCP OAuth revocation, blocking and password reset end protected reads on both versions', async () => {
  const revoke = (pair) => request('/api/auth/oauth/revoke', { method: 'POST',
    body: new URLSearchParams({ client_id: 'gis-platform-local', token: pair.refresh_token }),
  });
  const email = 'mcp-revoke@example.test';
  const consent = await mcpGrant(email);
  const cookie = await signIn(email, password);
  const otherGrant = await mcpConsent(cookie);
  await assertMcpStatus(consent.access_token, 200);
  assert.equal((await revoke(consent)).status, 200);
  assert.equal((await revoke(consent)).status, 200);
  await assertMcpStatus(consent.access_token, 401);
  await assertMcpStatus(otherGrant.access_token, 200);
  assert.equal((await (await refreshMcp(consent.refresh_token)).json()).error, 'invalid_grant');

  const blockedEmail = 'mcp-blocked@example.test';
  const blocked = await mcpGrant(blockedEmail);
  cli(['users', 'block', '--email', blockedEmail]);
  await assertMcpStatus(blocked.access_token, 401);
  cli(['users', 'unblock', '--email', blockedEmail]);
  await assertMcpStatus(blocked.access_token, 401);
  assert.equal((await (await refreshMcp(blocked.refresh_token)).json()).error, 'invalid_grant');

  const resetEmail = 'mcp-reset@example.test';
  const reset = await mcpGrant(resetEmail);
  assert.equal((await auth('request-password-reset', { email: resetEmail })).status, 200);
  const link = await emailLink(resetEmail, '/account/reset-password');
  assert.equal((await auth('reset-password', {
    token: new URL(link).searchParams.get('token'), newPassword: 'a-new-password-for-mcp-59',
  })).status, 200);
  await assertMcpStatus(reset.access_token, 401);
  assert.equal((await (await refreshMcp(reset.refresh_token)).json()).error, 'invalid_grant');
});

test('MCP OAuth lets a reader continue publicly after cancellation and reauthorize on the same connection', async () => {
  const email = 'mcp-resume@example.test';
  const original = describeCall('private-places');
  const unknown = describeCall('unknown-places');
  await register(email, password);
  const cookie = await signIn(email, password);
  const unauthorized = await startMcpAuthorization(`${gateway}/mcp`, callback);
  const denied = await authorizeMcp(unauthorized.authorizationUrl, cookie, { decision: 'deny' });
  assert.equal(denied.status, 303);
  const deniedCallback = new URL(denied.headers.get('Location'));
  assert.equal(deniedCallback.searchParams.get('error'), 'access_denied');
  assert.equal(deniedCallback.searchParams.has('code'), false);

  const anonymousReaders = [await connectMcp(gateway), connectModernMcp(gateway)];
  for (const reader of anonymousReaders) {
    const catalog = await reader('tools/call', { name: 'list_publications' });
    assert.deepEqual(catalog.structuredContent.publications.map(({ id }) => id), ['places']);
    assert.match(catalog.structuredContent.sign_in_hint, /после отмены входа/i);
    assert.match(catalog.structuredContent.sign_in_hint, /только по явной просьбе пользователя/i);
    assert.match(catalog.structuredContent.sign_in_hint, /отказ.*разрешени.*оболочк/i);
    const login = await reader('tools/call', { name: 'request_login' });
    assert.match(login.content[0].text, /публичн.*чтение/i);
    assert.match(login.content[0].text, /invalid_token/);
    assert.equal(login.structuredContent.resource, `${gateway}/mcp`);
    const observed = JSON.stringify({ catalog, login });
    for (const secret of [password, deniedCallback.href]) assert.equal(observed.includes(secret), false);
    assert.deepEqual(await reader('tools/call', original), await reader('tools/call', unknown));
    assert.equal((await reader('tools/call', describeCall('places'))).structuredContent.id, 'places');
  }

  cli(['access', 'grant', 'private-places', '--email', email]);
  const initial = await mcpConsent(cookie);
  await assertMcpStatus(initial.access_token, 200, 'private-places');
  assert.equal((await request('/api/auth/oauth/revoke', { method: 'POST',
    body: new URLSearchParams({ client_id: 'gis-platform-local', token: initial.refresh_token }),
  })).status, 200);
  await assertMcpStatus(initial.access_token, 401, 'private-places');
  await assertMcpStatus(initial.access_token, 401, 'places');
  assert.equal((await (await refreshMcp(initial.refresh_token)).json()).error, 'invalid_grant');

  cli(['access', 'revoke', 'private-places', '--email', email]);
  const renewed = await mcpConsent(cookie);
  const headers = bearer(renewed.access_token).headers;
  for (const reader of [await connectMcp(gateway, headers), connectModernMcp(gateway, headers)]) {
    assert.equal((await reader('tools/call', describeCall('places'))).structuredContent.id, 'places');
    const inaccessible = await reader('tools/call', original);
    assert.equal(inaccessible.isError, true);
    assert.deepEqual(inaccessible, await reader('tools/call', unknown));
    const observed = JSON.stringify(inaccessible);
    for (const secret of [initial.access_token, initial.refresh_token, renewed.access_token, renewed.refresh_token]) {
      assert.equal(observed.includes(secret), false);
    }
  }
});

test('MCP OAuth lets a browser-confirmed user read with current permissions on both versions', async () => {
  const login = { name: 'request_login', arguments: { transport_auth: true } };
  const loginRequests = [
    () => mcpRequest(gateway, 'tools/call', { id: 401, version: mcpVersion, params: login }),
    () => modernMcpRequest(gateway, 'tools/call', { params: login }),
  ];
  for (const send of loginRequests) {
    const response = await send();
    assert.equal(response.status, 401);
    assert.match(response.headers.get('WWW-Authenticate'), /^Bearer /);
    assert.ok(response.headers.get('WWW-Authenticate').includes(
      `resource_metadata="${gateway}/.well-known/oauth-protected-resource/mcp"`));
    await response.body?.cancel();
  }
  const anonymousClients = [await connectMcp(gateway), connectModernMcp(gateway)];
  for (const mcp of anonymousClients) {
    const { tools } = await mcp('tools/list');
    const oauth = { type: 'oauth2', scopes: ['mcp:read'] };
    assert.deepEqual(tools.find(tool => tool.name === 'list_publications')._meta?.securitySchemes,
      [{ type: 'noauth' }, oauth]);
    assert.deepEqual(tools.find(tool => tool.name === 'request_login')._meta?.securitySchemes, [oauth]);
    const catalog = await mcp('tools/call', { name: 'list_publications' });
    assert.match(catalog.structuredContent.sign_in_hint, /после выбора.*зарегистрироваться/i);
    assert.ok(catalog.structuredContent.sign_in_hint.includes(`${gateway}/account/register`));
    assert.match(catalog.structuredContent.sign_in_hint, /подтвердить (email|адрес электронной почты)/i);
    assert.ok(catalog.structuredContent.sign_in_hint.includes(`${gateway}/account/profile`));
    assert.match(catalog.structuredContent.sign_in_hint, /входит в браузере под новой подтверждённой учётной записью/);
    const request = await mcp('tools/call', { name: 'request_login' });
    assert.equal(request.isError, true);
    const [challenge] = request._meta['mcp/www_authenticate'];
    assert.ok(challenge.startsWith('Bearer '));
    assert.ok(challenge.includes(`resource_metadata="${gateway}/.well-known/oauth-protected-resource/mcp"`));
    assert.ok(challenge.includes('scope="mcp:read"'));
    assert.deepEqual(request.structuredContent, {
      status: 'sign_in_required',
      resource: `${gateway}/mcp`,
      issuer: gateway,
    });
    assert.match(request.content[0].text, /повтори исходный запрос с теми же параметрами/i);
    assert.match(request.content[0].text, /после согласия/i);
    assert.deepEqual(JSON.parse(request.content[1].text), request.structuredContent);
  }
  const flow = await startMcpAuthorization(`${gateway}/mcp`, callback);
  const begin = await request(flow.authorizationUrl);
  assert.equal(begin.status, 200);
  const signInPage = await begin.text();
  assert.match(signInPage, /data-next="\/account\/oauth\/authorize\?/);
  assert.match(signInPage, /Register in a new tab/);
  const email = 'mcp-reader@example.test';
  assert.equal((await auth('sign-up/email', { email, password, name: 'MCP Reader' })).status, 200);
  assert.equal((await auth('sign-in/email', { email, password })).status, 403);
  const verification = await emailLink(email, '/api/auth/verify-email');
  assert.equal((await request(verification)).status, 200);
  const cookie = await signIn(email, password);
  const consent = await request(flow.authorizationUrl, { headers: { Cookie: cookie } });
  assert.equal(consent.status, 200);
  assert.match(consent.headers.get('Content-Security-Policy'), /; form-action 'self' http:\/\/127\.0\.0\.1:8765;/);
  assert.equal(consent.headers.get('Referrer-Policy'), 'same-origin');
  assert.match(await consent.text(), /<button name="decision" value="allow_publications">Authorize catalog and HTTP API<\/button>/);
  assert.equal((await authorizeMcp(flow.authorizationUrl, cookie, {}, 'https://other.example.test')).status, 403);
  const denied = await authorizeMcp(flow.authorizationUrl, cookie, { decision: 'deny' });
  assert.equal(denied.status, 303);
  const deniedUrl = new URL(denied.headers.get('Location'));
  assert.equal(deniedUrl.searchParams.get('error'), 'access_denied');
  assert.equal(deniedUrl.searchParams.get('iss'), gateway);
  const accepted = await authorizeMcp(flow.authorizationUrl, cookie);
  assert.equal(accepted.status, 303);
  const result = new URL(accepted.headers.get('Location'));
  const code = result.searchParams.get('code');
  assert.ok(code);
  assert.equal(result.searchParams.get('iss'), gateway);
  const mismatched = new URL(result);
  mismatched.searchParams.set('iss', `${gateway}/`);
  await assert.rejects(flow.exchange(mismatched.href), /invalid issuer/);
  mismatched.searchParams.delete('iss');
  await assert.rejects(flow.exchange(mismatched.href), /invalid issuer/);
  mismatched.searchParams.set('iss', gateway);
  mismatched.searchParams.set('state', 'another-request');
  await assert.rejects(flow.exchange(mismatched.href), /does not match this request/);
  const { access_token, expires_in, token_type } = await flow.exchange(result.href);
  assert.equal(expires_in, 900);
  assert.equal(token_type, 'Bearer');
  assert.equal((await request(items, bearer(access_token))).status, 401);

  const personal = await createToken(cookie, 'Direct gateway');
  const headers = bearer(access_token).headers;
  const clients = [await connectMcp(gateway, headers), connectModernMcp(gateway, headers)];
  const catalog = async (mcp) => (await mcp('tools/call', { name: 'list_publications' })).structuredContent;
  const ids = ({ publications }) => publications.map(({ id }) => id);
  for (const mcp of clients) {
    const request = await mcp('tools/call', login);
    assert.deepEqual(request.structuredContent, {
      status: 'signed_in',
      resource: `${gateway}/mcp`,
      issuer: gateway,
      reader_url: `${gateway}/mcp/publication-reader.mjs`,
    });
    const { tools } = await mcp('tools/list');
    assert.deepEqual(tools.map(({ name }) => name).sort(),
      ['describe_publication', 'get_web_map_template', 'list_publications', 'request_login']);
    const signedInResult = await mcp('tools/call', { name: 'list_publications' });
    const signedIn = signedInResult.structuredContent;
    assert.deepEqual(ids(signedIn), ['places', 'registered-places']);
    assert.equal(Object.hasOwn(signedIn, 'sign_in_hint'), false);
    assert.deepEqual(signedInResult.content, [{ type: 'text', text: JSON.stringify(signedIn) }]);
    assert.equal((await mcp('tools/call', describeCall('registered-places'))).structuredContent.id, 'registered-places');
    const hidden = await mcp('tools/call', describeCall('private-places'));
    assert.equal(hidden.isError, true);
    assert.deepEqual(hidden, await mcp('tools/call', describeCall('unknown-places')));
  }
  cli(['access', 'grant', 'private-places', '--email', email]);
  assert.equal((await request(items, bearer(personal.secret))).status, 200);
  assert.equal((await request(items, { headers: {
    ...bearer(personal.secret).headers, 'X-GIS-MCP-Identity': 'ignored-at-public-ingress',
  } })).status, 200);
  for (const mcp of clients) {
    assert.deepEqual(ids(await catalog(mcp)), ['places', 'private-places', 'registered-places']);
    const description = await mcp('tools/call', describeCall('private-places'));
    assert.equal(description.structuredContent.id, 'private-places');
    assert.equal(description.structuredContent.url, `${gateway}${privateCollection}`);
    assert.equal(description.structuredContent.openapi_url, `${gateway}/pygeoapi/features/openapi?f=json`);
    const observed = JSON.stringify(description);
    for (const secret of [password, code, access_token, personal.secret]) assert.equal(observed.includes(secret), false);
  }
  cli(['access', 'revoke', 'private-places', '--email', email]);
  for (const mcp of clients) {
    assert.deepEqual(ids(await catalog(mcp)), ['places', 'registered-places']);
    assert.deepEqual(await mcp('tools/call', describeCall('private-places')), await mcp('tools/call', describeCall('unknown-places')));
  }
  const forged = await request(items, { headers: { 'X-GIS-MCP-Identity': 'forged' } });
  assert.equal(forged.status, 401);

  for (const headers of [bearer(personal.secret).headers, bearer('unknown-token').headers]) {
    const params = describeCall('private-places');
    const responses = await Promise.all([
      mcpRequest(gateway, 'tools/call', { id: 2, version: mcpVersion, headers, params }),
      modernMcpRequest(gateway, 'tools/call', { headers, params }),
    ]);
    for (const response of responses) {
      assert.equal(response.status, 401);
      assert.match(response.headers.get('WWW-Authenticate'), /error="invalid_token"/);
      assert.match(response.headers.get('WWW-Authenticate'), /oauth-protected-resource\/mcp"/);
      await response.body?.cancel();
    }
  }
});

test('MCP OAuth binds one-use authorization codes to the resource, redirect and PKCE verifier', async () => {
  const email = 'mcp-pkce@example.test';
  await register(email, password);
  const cookie = await signIn(email, password);
  const verifier = randomBytes(32).toString('base64url');
  const url = new URL('/account/oauth/authorize', gateway);
  url.search = new URLSearchParams({
    client_id: 'gis-platform-local', redirect_uri: callback, response_type: 'code',
    resource: `${gateway}/mcp`, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), state: 'pkce-flow',
  }).toString();
  const foreign = await authorizeMcp(url.href, cookie, { redirect_uri: 'https://example.test/callback' });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.headers.get('Location'), null);
  const deniedResource = await authorizeMcp(url.href, cookie, { resource: `${gateway}/other` });
  const deniedRedirect = new URL(deniedResource.headers.get('Location'));
  assert.equal(deniedRedirect.searchParams.get('error'), 'invalid_target');
  assert.equal(deniedRedirect.searchParams.get('iss'), gateway);
  const accepted = await authorizeMcp(url.href, cookie);
  assert.equal(accepted.status, 303);
  const code = new URL(accepted.headers.get('Location')).searchParams.get('code');
  const exchange = (overrides = {}) => request('/api/auth/oauth/token', {
    method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: 'gis-platform-local', redirect_uri: callback,
      resource: `${gateway}/mcp`, code, code_verifier: verifier, ...overrides,
    }),
  });
  for (const [change, expected] of [
    [{ code_verifier: 'A'.repeat(43) }, 'invalid_grant'],
    [{ redirect_uri: 'http://127.0.0.1:8766/callback' }, 'invalid_grant'],
    [{ resource: `${gateway}/other` }, 'invalid_target'],
  ]) {
    const result = await exchange(change);
    assert.equal(result.status, 400);
    assert.equal((await result.json()).error, expected);
  }
  const concurrent = await Promise.all([exchange(), exchange()]);
  assert.deepEqual(concurrent.map(({ status }) => status).sort(), [200, 400]);
  await Promise.all(concurrent.map(({ body }) => body?.cancel()));
  assert.equal((await (await exchange()).json()).error, 'invalid_grant');
});

test('anonymous MCP hides a configured private publication from the catalog and from direct tool calls', async () => {
  const home = await request('/', { headers: { Cookie: 'gis.session_token=invalid' } });
  assert.equal(home.status, 200);
  assert.ok((await home.text()).includes(`<a href="${gateway}/mcp">MCP</a>`));

  for (const response of await Promise.all([mcpInitialize(gateway), modernMcpRequest(gateway, 'server/discover')])) {
    assert.equal(response.status, 200);
    const { result } = JSON.parse(await responseMessage(response));
    assert.match(result.instructions, /первом анонимном просмотре в диалоге/);
    assert.match(result.instructions, /зарегистрироваться, войти или продолжить анонимно/);
    assert.match(result.instructions, /только по явной просьбе пользователя/);
  }

  for (const mcp of [await connectMcp(gateway), connectModernMcp(gateway)]) {
    const catalog = await mcp('tools/call', { name: 'list_publications' });
    assert.deepEqual(catalog.structuredContent.publications.map(({ id }) => id), ['places']);
    assert.match(catalog.structuredContent.sign_in_hint, /анонимно/);
    assert.match(catalog.structuredContent.sign_in_hint, /могут быть доступны/);
    assert.match(catalog.structuredContent.sign_in_hint, /зарегистрироваться, войти или продолжить анонимно/);
    assert.match(catalog.structuredContent.sign_in_hint, /один раз/);
    assert.match(catalog.structuredContent.sign_in_hint, /только по явной просьбе пользователя/);
    assert.match(catalog.structuredContent.sign_in_hint, /если request_login недоступен/i);
    assert.ok(catalog.structuredContent.sign_in_hint.includes(`MCP ${gateway}/mcp`));
    assert.ok(catalog.structuredContent.sign_in_hint.includes(`сайт GIS Platform ${gateway}`));
    assert.match(catalog.structuredContent.sign_in_hint, /OpenCode Desktop.*сам запусти штатную операцию mcp auth/);
    assert.match(catalog.structuredContent.sign_in_hint, /Codex.*штатное действие входа/);
    assert.equal(JSON.parse(catalog.content[0].text).sign_in_hint, catalog.structuredContent.sign_in_hint);
    const invitation = catalog.content[1];
    assert.equal(invitation?.type, 'text');
    assert.match(invitation.text, /Хотите зарегистрироваться, войти или продолжить анонимно\?/);
    assert.match(invitation.text, /первом анонимном просмотре/);
    const empty = await mcp('tools/call', {
      name: 'list_publications', arguments: { query: 'private-places' },
    });
    assert.deepEqual(empty.structuredContent, {
      publications: [], protocol_roots: [], sign_in_hint: catalog.structuredContent.sign_in_hint,
    });
    assert.deepEqual(empty.content[1], invitation);
    const describe = (publication_id) => mcp('tools/call', describeCall(publication_id));
    const hiddenDescription = await describe('private-places');
    assert.equal(hiddenDescription.isError, true);
    assert.equal(hiddenDescription.content[0].text, 'Публикация не найдена');
    assert.deepEqual(hiddenDescription, await describe('unconfigured-places'));
  }
});

test('a signed-in user can create a named token and read a private publication with Bearer', async () => {
  const email = 'token-owner@example.test';
  await register(email, password);
  const cookie = await signIn(email, password);
  cli(['access', 'grant', 'private-places', '--email', email]);
  const created = await auth('tokens/create', { name: 'QGIS' }, cookie);
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const { id, name, secret } = await created.json();
  assert.ok(id && typeof secret === 'string' && secret.length > 32);
  assert.equal(name, 'QGIS');
  const list = await request('/api/auth/tokens', { headers: { Cookie: cookie } });
  const listing = await list.text();
  assert.equal(listing.includes(secret), false);
  assert.deepEqual(JSON.parse(listing).tokens.map(({ id, name }) => ({ id, name })), [{ id, name }]);
  const feature = await request(items, { headers: { Authorization: `Bearer ${secret}` } });
  assert.equal(feature.status, 200);
  assert.equal((await feature.json()).id, 'central');
});

function cli(args, expected = 'OK', exitCode = 0, environment = {}) {
  const result = spawnSync(process.execPath, ['dist/cli.js', ...args, '--json'], {
    env: { ...process.env, ...environment }, encoding: 'utf8',
    timeout: ['config', 'provider'].includes(args[0]) ? 180_000 : 15_000, windowsHide: true,
  });
  assert.ifError(result.error);
  const response = JSON.parse(result.stdout);
  assert.equal(response.code, expected, result.stdout);
  assert.equal(response.status, exitCode === 0 ? 'ok' : 'error');
  assert.equal(result.status, exitCode, result.stderr);
  return response.data;
}

function dockerJson(...args) {
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000, windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

function compose(...args) {
  const revision = process.env.GIS_REVISION_DIR;
  return dockerJson('compose', '-f', 'compose.yaml', '-f', 'compose.auth.yaml', '-f', 'compose.mailpit.yaml',
    '-f', join(revision, 'compose.admin.json'), ...args);
}

function operator(name) {
  return {
    GIS_ADMIN_CERT_FILE: join(process.env.GIS_TEST_RESULTS, `${name}.pem`),
    GIS_ADMIN_KEY_FILE: join(process.env.GIS_TEST_RESULTS, `${name}-key.pem`),
  };
}

function publications(user) {
  return user.publications.map(({ id }) => id);
}

const bearer = (secret) => ({ headers: { Authorization: `Bearer ${secret}` } });
const day = 24 * 60 * 60 * 1000;

async function createToken(cookie, name) {
  const response = await auth('tokens/create', { name }, cookie);
  assert.equal(response.status, 201);
  return response.json();
}

async function tokens(cookie) {
  const response = await request('/api/auth/tokens', { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  return (await response.json()).tokens;
}

test('Bearer expiry moves on admission and current grants govern data and metadata', async () => {
  const email = 'token-sliding@example.test';
  await register(email, password);
  const cookie = await signIn(email, password);
  const { id, secret, createdAt, expiresAt } = await createToken(cookie, 'Expiry');
  assert.ok(Math.abs(Date.parse(expiresAt) - Date.parse(createdAt) - 90 * day) < 1000);
  await setTimeout(20);
  assert.equal((await request(items, bearer(secret))).status, 403);
  assert.equal((await tokens(cookie)).find((token) => token.id === id).expiresAt, expiresAt);
  cli(['access', 'grant', 'private-places', '--email', email]);
  const admitted = await request(items, bearer(secret));
  assert.equal(admitted.status, 200);
  const extended = (await tokens(cookie)).find((token) => token.id === id).expiresAt;
  assert.ok(Date.parse(extended) > Date.parse(expiresAt));
  assert.ok(Math.abs(Date.parse(extended) - Date.now() - 90 * day) < 5000);
  const catalog = await request('/pygeoapi/features/collections?f=json', bearer(secret));
  assert.deepEqual((await catalog.json()).collections.map(({ id }) => id),
    ['registered-places', 'places', 'private-places']);
  const api = await request('/pygeoapi/features/openapi?f=json', bearer(secret));
  const openapi = await api.json();
  assert.deepEqual(openapi.paths['/collections/private-places/items'].get.security, [{ session: [] }, { bearer: [] }]);
  assert.deepEqual(openapi.components.securitySchemes.bearer, { type: 'http', scheme: 'bearer' });
  assert.equal(openapi.paths['/collections/other-private/items'], undefined);
  // The linked catalog is filtered by the same rights as collection data.
  const linkedCatalog = await request('/pygeoapi/features/collections?f=jsonld', bearer(secret));
  assert.equal(linkedCatalog.status, 200);
  assert.deepEqual((await linkedCatalog.json()).dataset.map((entry) => new URL(entry['@id']).pathname),
    ['/pygeoapi/features/collections/registered-places', '/pygeoapi/features/collections/places', privateCollection]);
  cli(['access', 'revoke', 'private-places', '--email', email]);
  assert.equal((await request(items, bearer(secret))).status, 403);
  assert.equal((await request('/pygeoapi/features/collections/registered-places/items?f=json', bearer(secret))).status, 200);
  const beforePublic = (await tokens(cookie))[0].expiresAt;
  await setTimeout(20);
  assert.equal((await request(publicItems, bearer(secret))).status, 200);
  const afterPublic = (await tokens(cookie))[0].expiresAt;
  assert.ok(Date.parse(afterPublic) > Date.parse(beforePublic));
  assert.equal((await request(publicItems)).status, 200);
  assert.equal((await request(publicItems, bearer('invalid'))).status, 200);
  assert.equal((await tokens(cookie))[0].expiresAt, afterPublic);

  // Place the existing key in the past without changing the host clock or the 90-day policy.
  assert.match(id, /^[A-Za-z0-9_-]+$/);
  compose('exec', '-T', 'postgres', 'psql', '-U', 'gis', '-d', 'gis', '-c',
    `UPDATE apikey SET "expiresAt" = clock_timestamp() - interval '1 second' WHERE id = '${id}';`);
  const expired = (await tokens(cookie))[0].expiresAt;
  assert.equal((await request(publicItems, bearer(secret))).status, 200);
  assert.equal((await request(items, bearer(secret))).status, 401);
  assert.equal((await tokens(cookie))[0].expiresAt, expired);
});

test('own and operator revocation affect one token and cannot be undone by concurrent use', async () => {
  const email = 'token-revocation@example.test';
  const outsider = 'token-outsider@example.test';
  for (const account of [email, outsider]) await register(account, password);
  const cookie = await signIn(email, password);
  const otherCookie = await signIn(outsider, password);
  const { userId } = cli(['access', 'grant', 'private-places', '--email', email]);
  const page = await request('/account/tokens', { headers: { Cookie: cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Personal tokens/);
  const first = await createToken(cookie, 'First');
  const second = await createToken(cookie, 'Second');
  const api = await request('/api/auth/tokens', bearer(first.secret));
  assert.equal(api.status, 401);
  assert.equal(await (await request('/api/auth/get-session', bearer(first.secret))).json(), null);
  const foreign = await request('/api/auth/tokens/create', {
    method: 'POST', headers: { Cookie: cookie, Origin: 'https://other.example.test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Cross-origin' }),
  });
  assert.equal(foreign.status, 403);
  for (const [body, status] of [['{', 400], [JSON.stringify({ name: 'x'.repeat(4096) }), 413]]) {
    const invalid = await request('/api/auth/tokens/create', {
      method: 'POST', headers: { Cookie: cookie, Origin: gateway, 'Content-Type': 'application/json' }, body,
    });
    assert.equal(invalid.status, status);
  }
  assert.equal((await auth('tokens/revoke', { id: first.id }, otherCookie)).status, 404);
  const listing = cli(['tokens', 'list', '--user-id', userId], 'OK', 0, operator('reader')).tokens;
  assert.deepEqual(new Set(listing.map(({ id }) => id)), new Set([first.id, second.id]));
  assert.equal(JSON.stringify(listing).includes(first.secret), false);
  cli(['tokens', 'revoke', second.id, '--email', email], 'FORBIDDEN', 4, operator('reader'));
  cli(['tokens', 'revoke', second.id, '--email', outsider], 'NOT_FOUND', 3, operator('writer'));
  const competing = [request(items, bearer(first.secret)), auth('tokens/revoke', { id: first.id }, cookie)];
  const [read, revoked] = await Promise.all(competing);
  assert.ok([200, 401].includes(read.status));
  assert.equal(revoked.status, 204);
  assert.equal((await request(items, bearer(first.secret))).status, 401);
  assert.equal((await request(publicItems, bearer(first.secret))).status, 200);
  assert.equal((await request(items, bearer(second.secret))).status, 200);
  const beforeBlock = (await tokens(cookie)).find(({ id }) => id === second.id).expiresAt;
  const pending = request(items, bearer(second.secret));
  cli(['users', 'block', '--user-id', userId]);
  assert.ok([200, 403].includes((await pending).status));
  assert.equal((await request(items, bearer(second.secret))).status, 403);
  const blocked = () => cli(['tokens', 'list', '--email', email]).tokens.find(({ id }) => id === second.id).expiresAt;
  const expiryWhileBlocked = blocked();
  assert.ok(Date.parse(expiryWhileBlocked) >= Date.parse(beforeBlock));
  assert.equal((await request(publicItems, bearer(second.secret))).status, 200);
  assert.equal(blocked(), expiryWhileBlocked);
  cli(['users', 'unblock', '--user-id', userId]);
  const concurrent = request(items, bearer(second.secret));
  cli(['tokens', 'revoke', second.id, '--user-id', userId], 'OK', 0, operator('writer'));
  assert.ok([200, 401].includes((await concurrent).status));
  assert.equal((await request(items, bearer(second.secret))).status, 401);
  cli(['tokens', 'revoke', second.id, '--email', email], 'NO_CHANGE');
});

test('password change and recovery invalidate all tokens and older web sessions', async () => {
  const email = 'token-recovery@example.test';
  const changed = 'next-password-17';
  const recovered = 'recovered-password-17';
  const registered = '/pygeoapi/features/collections/registered-places/items?f=json';
  await register(email, password);
  const current = await signIn(email, password);
  const other = await signIn(email, password);
  const beforeChange = await Promise.all([createToken(current, 'One'), createToken(other, 'Two')]);
  assert.equal((await auth('change-password', { currentPassword: 'wrong-password', newPassword: changed }, current)).status, 400);
  for (const { secret } of beforeChange) assert.equal((await request(registered, bearer(secret))).status, 200);
  const update = await auth('change-password', { currentPassword: password, newPassword: changed }, current);
  assert.equal(update.status, 200);
  const kept = cookieFrom(update);
  for (const { secret } of beforeChange) assert.equal((await request(registered, bearer(secret))).status, 401);
  assert.equal(await session(other), null);
  assert.equal(await session(current), null);
  assert.ok((await session(kept)).user);

  const beforeRecovery = await createToken(kept, 'After password change');
  const otherAfterChange = await signIn(email, changed);
  assert.equal((await auth('request-password-reset', { email })).status, 200);
  const link = await emailLink(email, '/account/reset-password');
  const reset = await auth('reset-password', { token: new URL(link).searchParams.get('token'), newPassword: recovered });
  assert.equal(reset.status, 200);
  assert.equal((await request(registered, bearer(beforeRecovery.secret))).status, 401);
  assert.equal(await session(kept), null);
  assert.equal(await session(otherAfterChange), null);
  const fresh = await createToken(await signIn(email, recovered), 'After recovery');
  assert.equal((await request(registered, bearer(fresh.secret))).status, 200);
});

test('publication request records correlate stable IDs without logging credentials or invalid identities', async () => {
  const email = 'token-audit@example.test';
  await register(email, password);
  const cookie = await signIn(email, password);
  const { userId } = cli(['access', 'grant', 'private-places', '--email', email]);
  const { id, secret } = await createToken(cookie, 'Audited');
  const claims = 'caller-supplied-id';
  const admitted = await request(items, { headers: { Authorization: `Bearer ${secret}`, 'X-GIS-Request-Id': claims } });
  assert.equal(admitted.status, 200);
  const rejected = await request('/pygeoapi/features/collections/other-private?f=json', bearer(secret));
  assert.equal(rejected.status, 403);
  const publicAccess = await request(publicItems, bearer(secret));
  assert.equal(publicAccess.status, 200);
  const fake = 'fake-token-that-must-never-appear-in-request-records';
  const fallback = await request(publicItems, { headers: { Authorization: `Bearer ${fake}`, Cookie: cookie } });
  assert.equal(fallback.status, 200);
  const ids = [admitted, rejected, publicAccess, fallback].map((response) => response.headers.get('x-request-id'));
  for (const requestId of ids) assert.match(requestId, /^[0-9a-f-]{36}$/i);
  assert.equal(new Set(ids).size, ids.length);
  const output = compose('logs', '--no-color', '--no-log-prefix', 'access', 'caddy');
  for (const value of [secret, cookie, fake, claims]) assert.equal(output.includes(value), false);
  const byId = new Map(output.split(/\r?\n/).filter((line) => line.startsWith('{"event":"publication.request"'))
    .map((line) => JSON.parse(line)).map(({ requestId, event, ...entry }) => [requestId, entry]));
  assert.deepEqual(byId.get(ids[0]), { publicationId: 'private-places', userId, tokenId: id, status: 200 });
  assert.deepEqual(byId.get(ids[1]), { publicationId: 'other-private', userId, tokenId: id, status: 403 });
  assert.deepEqual(byId.get(ids[2]), { publicationId: 'places', userId, tokenId: id, status: 200 });
  assert.deepEqual(byId.get(ids[3]), { publicationId: 'places', status: 200 });
  const gatewayLog = gatewayRecords(output);
  for (const [index, [publicationId, status]] of [['private-places', 200], ['other-private', 403],
    ['places', 200], ['places', 200]].entries()) {
    assert.equal(gatewayLog.get(ids[index])?.publicationId, publicationId);
    assert.equal(gatewayLog.get(ids[index])?.status, status);
  }
});

function gatewayRecords(log) {
  return new Map(log.split(/\r?\n/).filter((line) => line.includes('"logger":"http.log.access"'))
    .map((line) => JSON.parse(line)).map((entry) => [entry.requestId, entry]));
}

test('anonymous visitors receive 401 for a private publication and cannot see it in shared descriptions', async () => {
  const items = await fetch(`${gateway}${privateCollection}/items?f=json`);
  assert.equal(items.status, 401);
  assert.match(items.headers.get('www-authenticate'), /^Session\b/);
  assert.equal(items.headers.get('cache-control'), 'no-store');
  assert.equal((await items.json()).code, 'Unauthorized');

  const catalog = await fetch(`${gateway}/pygeoapi/features/collections?f=json`);
  assert.equal(catalog.status, 200);
  assert.deepEqual((await catalog.json()).collections.map(({ id }) => id), ['places']);
  const openapi = await fetch(`${gateway}/pygeoapi/features/openapi?f=json`);
  assert.equal(openapi.status, 200);
  assert.doesNotMatch(await openapi.text(), /private-places|other-private/);
});

test('personal grants and revocations apply to the next request for exactly one publication', async (t) => {
  const email = '-grantee@example.test';
  await register(email, password, 'Grant reader');
  const cookie = await signIn(email, password);
  const options = { headers: { Cookie: cookie } };
  const landing = async (sessionOptions) => {
    const response = await request('/', sessionOptions);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-type'), /^text\/html/);
    return response.text();
  };
  const guest = await landing();
  assert.match(guest, /\/account\/register/);
  const loginUrl = guest.match(/href="([^"]*\/account\/login[^"]*)"/)?.[1];
  assert.ok(loginUrl);
  assert.equal(new URL(loginUrl).origin, gateway);
  const login = await request(loginUrl);
  assert.equal(login.status, 200);
  const loginForm = await login.text();
  assert.match(loginForm, /href="\/">На главную<\/a>/);
  assert.doesNotMatch(loginForm, /href="[^"]*\/account\/login/);
  assert.equal((await session(cookie)).user.email, email);
  const signedInHome = await landing(options);
  assert.deepEqual({
    returnsToHome: loginForm.includes('data-next="/"'),
    offersProfile: /href="[^"]*\/account\/profile"/.test(signedInHome),
    offersGuestLinks: /\/account\/(login|register)/.test(signedInHome),
  }, { returnsToHome: true, offersProfile: true, offersGuestLinks: false });
  assert.match(signedInHome, /Вход выполнен как <span data-gis-user-name>Grant reader<\/span>/);
  assert.match(signedInHome, />Выйти<\/button>/);
  assert.doesNotMatch(signedInHome, /href="\/">На главную/);
  const profile = await request('/account/profile', options);
  assert.equal(profile.headers.get('cache-control'), 'no-store');
  const profilePage = await profile.text();
  assert.match(profilePage, /Вход выполнен как <span data-gis-user-name>Grant reader<\/span>/);
  assert.match(profilePage, /href="\/">На главную<\/a>/);
  assert.doesNotMatch(profilePage, /href="[^"]*\/account\/(?:login|register|profile)|>Features<\/a>/);
  assert.equal([...profilePage.matchAll(/>Выйти<\/button>/g)].length, 1);
  const device = await request('/mcp/web-map/v1/device', {
    method: 'POST', headers: { Origin: 'null' },
    body: new URLSearchParams({ publication_ids: 'registered-places' }),
  });
  assert.equal(device.status, 200);
  const webMapConsent = await request((await device.json()).verification_uri_complete, options);
  assert.equal(webMapConsent.status, 200);
  const webMapConsentHtml = await webMapConsent.text();
  assert.match(webMapConsentHtml, /href="\/">На главную<\/a>/);
  assert.match(webMapConsentHtml, /<button name="decision" value="allow">/);
  assert.doesNotMatch(webMapConsentHtml, /Вход выполнен как|>Выйти<\/button>|href="\/account\/(?:profile|login|register)/);
  assert.match(guest, /\/pygeoapi\/features\/collections\/places/);
  assert.doesNotMatch(guest, /registered-places|private-places|other-private/);
  const schemaUrl = `${gateway}/pygeoapi/features/openapi?f=json`;
  for (const path of ['collections', 'conformance', 'openapi']) {
    const metadata = await request(`/pygeoapi/features/${path}?f=html`, options);
    assert.equal(metadata.status, 200);
    assert.equal(metadata.headers.get('cache-control'), 'no-store');
    const html = await metadata.text();
    assert.match(html, /href="\/">На главную<\/a>/);
    assert.match(html, /Вход выполнен как/);
    assert.match(html, /data-gis-user-name>Grant reader<\/span>/);
  }
  const guestSchema = await (await request(schemaUrl)).json();
  assert.ok(guestSchema.paths['/collections/places/items']);
  assert.equal(guestSchema.paths['/collections/private-places/items'], undefined);
  assert.match(await landing(options), /\/pygeoapi\/features\/collections\/registered-places/);
  const other = '/pygeoapi/features/collections/other-private/items/central?f=json';
  assert.equal((await request(items, options)).status, 403);
  const protectedMap = privateCollection + '/items/central?f=html';
  assert.equal((await request(protectedMap)).status, 401);
  assert.equal((await request(protectedMap, options)).status, 403);
  const grant = cli(['access', 'grant', 'private-places', '--email', '-GRANTEE@EXAMPLE.TEST']);
  assert.ok(grant.userId);
  assert.equal(grant.publicationId, 'private-places');
  const publicCollection = '/pygeoapi/features/collections/places';
  const marker = '.leaflet-marker-pane img.leaflet-marker-icon';
  const mapPaths = [publicCollection + '?f=html', publicCollection + '/items?f=html&limit=1',
    publicCollection + '/items/central?f=html', protectedMap];
  for (const path of mapPaths) {
    const page = await request(path, path === protectedMap ? options : undefined);
    assert.equal(page.status, 200, path);
    assert.match(page.headers.get('content-type'), /^text\/html/, path);
    assert.equal(page.headers.get('referrer-policy'), 'strict-origin-when-cross-origin', path);
    const scripts = page.headers.get('content-security-policy').split(';')[0].split(' ');
    assert.equal(scripts.shift(), 'script-src');
    assert.match(scripts.shift(), /^'sha256-[^']+'$/, path);
    assert.deepEqual(scripts, ['leaflet.js', 'leaflet.markercluster.js', 'map.js']
      .map((file) => `${gateway}/pygeoapi/features/static/gis-features-map/${file}`), path);
    const html = await page.text();
    assert.match(html, /type="application\/json" id="gis-features-map-data"/, path);
    assert.doesNotMatch(html, /<script[^>]+(?:unpkg.com\/leaflet|unsafe-inline)/, path);
  }
  for (const path of ['/pygeoapi', '/pygeoapi/features?f=html', publicCollection + '/items?f=json', schemaUrl]) {
    const page = await request(path);
    assert.equal(page.status, 200, path);
    assert.ok(!page.headers.get('content-security-policy')?.includes('/static/gis-features-map/'), path);
    await page.body?.cancel();
  }
  await t.test('Leaflet renders public and authorized geometry through the gateway', {
    skip: !process.env.GIS_TEST_CHROME && 'Set GIS_TEST_CHROME to check native Features maps.',
  }, async () => {
    const epsg4326 = new URLSearchParams({ crs: 'http://www.opengis.net/def/crs/EPSG/0/4326' });
    // At zoom 15, the tile containing the fixture point at 37.62E, 55.75N.
    const centralTile = '/15/19808/10244.png';
    await inspectFeaturesMaps({ gateway, results: join(dirname(process.env.GIS_TEST_CONFIG), 'features-maps'), pages: [
      { path: publicCollection + '?f=html', shape: '.leaflet-overlay-pane path' },
      { path: publicCollection + '/items?limit=1', shape: marker },
      { path: publicCollection + '/items/central', shape: marker },
      { path: publicCollection + '/items/central?crs=', shape: marker, expectedTile: centralTile },
      { path: publicCollection + '/items/central?' + epsg4326, shape: marker, expectedTile: centralTile },
      { path: '/pygeoapi/features/collections/registered-places/items?limit=1', shape: marker, cookie },
      { path: privateCollection + '/items/central', shape: marker, cookie },
    ] });
  });
  const personalized = await landing(options);
  const collectionUrls = ['registered-places', 'places', 'private-places']
    .map((id) => `${gateway}/pygeoapi/features/collections/${id}`);
  for (const url of collectionUrls) {
    assertLandingOpenApi(personalized, url, schemaUrl);
    assertLandingPublication(personalized, url, 'pygeoapi (file-features)', 'OGC API – Features',
      'https://www.ogc.org/standards/ogcapi-features/');
  }
  const positions = collectionUrls.map((url) => personalized.indexOf(`href="${url}"`));
  assert.ok(positions[0] < positions[1] && positions[1] < positions[2], 'Publication order is preserved after granting access');
  assert.doesNotMatch(personalized, /other-private/);
  cli(['access', 'grant', 'private-places', '--user-id', grant.userId], 'NO_CHANGE');
  const response = await request(items, options);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).id, 'central');
  assert.equal((await request(other, options)).status, 403);
  const detail = await request(`${privateCollection}?f=json`, options);
  assert.equal(detail.status, 200);
  const linked = new URL((await detail.json()).links.find(({ rel, type }) => rel === 'items' && type === 'application/geo+json').href);
  assert.equal(linked.origin, gateway);
  linked.searchParams.set('limit', '1');
  const page = await request(linked, options);
  assert.equal(page.status, 200);
  const next = (await page.json()).links.find(({ rel }) => rel === 'next').href;
  assert.equal((await request(next, options)).status, 200);

  const catalog = await request('/pygeoapi/features/collections', { headers: { Cookie: cookie, Accept: 'application/ld+json' } });
  assert.deepEqual((await catalog.json()).dataset.map((entry) => new URL(entry['@id']).pathname), [
    '/pygeoapi/features/collections/registered-places', '/pygeoapi/features/collections/places', privateCollection,
  ]);
  const api = await request(schemaUrl, options);
  const openapi = await api.json();
  const operation = openapi.paths['/collections/private-places/items'].get;
  assert.deepEqual(operation.security, [{ session: [] }, { bearer: [] }]);
  assert.ok(operation.responses['401'].headers['WWW-Authenticate']);
  assert.ok(operation.responses['403']);
  assert.ok(operation.responses['503']);
  assert.doesNotMatch(JSON.stringify(openapi), /other-private|Other closed places/);

  cli(['access', 'revoke', 'private-places', '--user-id', grant.userId]);
  assert.doesNotMatch(await landing(options), /private-places/);
  assert.equal((await request(protectedMap, options)).status, 403);
  cli(['access', 'revoke', 'private-places', '--user-id', grant.userId], 'NO_CHANGE');
  assert.equal((await request(items, options)).status, 403);
  assert.equal((await request(next, options)).status, 403);
  for (const path of ['/pygeoapi/features/collections?f=html', '/pygeoapi/features/openapi?f=yaml']) {
    const metadata = await request(path, options);
    assert.equal(metadata.status, 200);
    assert.doesNotMatch(await metadata.text(), /private-places|Closed places/);
  }
  assert.equal((await auth('sign-out', {}, cookie)).status, 200);
  assert.equal(await session(cookie), null);
  const signedOutHome = await landing(options);
  assert.match(signedOutHome, /\/account\/login/);
  assert.doesNotMatch(signedOutHome, /\/account\/profile|registered-places|Вход выполнен как|>Выйти<\/button>/);
});

test('a confirmed administrator can read all modes and an ordinary account lacks private access', async () => {
  for (const email of ['ordinary@example.test', 'administrator@example.test']) {
    await register(email, password);
  }
  const ordinary = await signIn('ordinary@example.test', password);
  const administrator = await signIn('administrator@example.test', password);
  const denied = await request(items, { headers: { Cookie: ordinary } });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, 'Forbidden');
  assert.equal(denied.headers.get('www-authenticate'), null);

  const allowed = await request(items, { headers: { Cookie: administrator } });
  assert.equal(allowed.status, 200);
  assert.equal((await allowed.json()).id, 'central');
  const catalog = await request('/pygeoapi/features/collections?f=json', { headers: { Cookie: administrator } });
  assert.deepEqual((await catalog.json()).collections.map(({ id }) => id),
    ['registered-places', 'places', 'private-places', 'other-private']);
  const api = await request('/pygeoapi/features/openapi?f=json', { headers: { Cookie: administrator } });
  assert.ok((await api.json()).paths['/collections/other-private/items']);
  const head = await request(items, { method: 'HEAD', headers: { Cookie: administrator } });
  assert.equal(head.status, 200);
  const flow = await startMcpAuthorization(`${gateway}/mcp`, callback);
  const approval = await authorizeMcp(flow.authorizationUrl, administrator);
  assert.equal(approval.status, 303);
  const { access_token } = await flow.exchange(approval.headers.get('Location'));
  const headers = bearer(access_token).headers;
  for (const mcp of [await connectMcp(gateway, headers), connectModernMcp(gateway, headers)]) {
    assert.equal((await mcp('tools/call', describeCall('private-places'))).structuredContent.id, 'private-places');
    assert.equal((await mcp('tools/call', describeCall('other-private'))).structuredContent.id, 'other-private');
  }
  cli(['users', 'block', '--email', 'administrator@example.test']);
  assert.equal((await request(items, { headers: { Cookie: administrator } })).status, 403);
  assert.equal((await modernMcpRequest(gateway, 'tools/call', { headers, params: describeCall('private-places') })).status, 401);
  const users = cli(['users', 'list']).users;
  assert.deepEqual(publications(users.find(({ email }) => email === 'administrator@example.test')), ['places']);
  cli(['users', 'unblock', '--email', 'administrator@example.test']);
});

test('authorized operators export user access to an Excel workbook', async () => {
  const email = 'export-reader@example.test';
  await register(email, password, '=1+1');
  cli(['access', 'grant', 'private-places', '--email', email]);
  const file = join(process.env.GIS_TEST_RESULTS, 'users.xlsx');

  cli(['users', 'list', '--xlsx', file], 'FORBIDDEN', 4, operator('agent'));
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const output = cli(['users', 'list', '--xlsx', file], 'OK', 0, operator('reader'));
  assert.equal(output.file, file);
  assert.ok(output.count >= 1);
  const { strFromU8, unzipSync } = await import('fflate');
  const workbook = unzipSync(await readFile(file));
  assert.ok(workbook['xl/workbook.xml']);
  const sheets = Object.entries(workbook).filter(([name]) => /^xl\/(worksheets\/sheet\d+|sharedStrings)\.xml$/.test(name))
    .map(([, content]) => strFromU8(content)).join('\n');
  assert.match(sheets, /export-reader@example\.test/);
  assert.match(sheets, /=1\+1/);
  assert.doesNotMatch(sheets, /<f[ >]/);
  assert.match(sheets, /private-places/);
  cli(['users', 'list', '--xlsx', file], 'INVALID_INPUT', 2, operator('reader'));
});

test('user summaries and the gateway reflect blocking and unblocking', async () => {
  const email = 'block-reader@example.test';
  const pending = 'unverified@example.test';
  await register(email, password, 'Block reader');
  const cookie = await signIn(email, password);
  const { user: { id } } = await session(cookie);
  assert.equal((await auth('sign-up/email', { email: pending, password, name: 'Unverified' })).status, 200);
  cli(['access', 'grant', 'private-places', '--email', email]);
  cli(['access', 'grant', 'private-places', '--email', pending]);
  const options = { headers: { Cookie: cookie } };
  assert.equal((await request(items, options)).status, 200);
  const readUser = (email) => cli(['users', 'list']).users.find((user) => user.email === email);
  const active = readUser(email);
  assert.equal(active.id, id);
  assert.equal(active.name, 'Block reader');
  assert.ok(Number.isFinite(Date.parse(active.registeredAt)));
  assert.equal(active.status, 'active');
  assert.deepEqual(publications(active), ['registered-places', 'places', 'private-places']);
  assert.ok(active.publications.every(({ anonymous }) => !anonymous));
  const unverified = readUser(pending);
  assert.equal(unverified.status, 'unverified');
  assert.deepEqual(publications(unverified), ['places']);
  assert.equal(unverified.publications[0].anonymous, true);
  assert.equal((await auth('sign-in/email', { email: pending, password })).status, 403);

  cli(['users', 'block', '--user-id', id]);
  cli(['users', 'block', '--email', email], 'NO_CHANGE');
  assert.equal((await request(items, options)).status, 403);
  assert.equal((await request(publicItems, options)).status, 200);
  assert.equal((await auth('sign-in/email', { email, password })).status, 403);
  const blocked = readUser(email);
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(publications(blocked), ['places']);
  assert.equal(blocked.publications[0].anonymous, true);
  cli(['users', 'unblock', '--email', email]);
  const confirmed = await signIn(email, password);
  assert.equal((await request(items, { headers: { Cookie: confirmed } })).status, 200);

});

test('CLI validation and delegation return one JSON result with stable codes', () => {
  assert.equal(cli(['status'], 'OK', 0, operator('agent')).access, 'ready');
  const diagnostics = cli(['doctor', '--publication', 'private-places'], 'OK', 0, operator('agent'));
  assert.equal(diagnostics.publicationId, 'private-places');
  assert.equal(diagnostics.gateway, 'ready');
  assert.deepEqual(diagnostics.publications, [
    { publicationId: 'private-places', instance: 'ready', source: 'ready' },
  ]);
  cli(['doctor', '--publication', 'absent'], 'NOT_FOUND', 3, operator('agent'));
  cli(['users', 'list'], 'FORBIDDEN', 4, operator('agent'));
  cli(['users', 'list'], 'FORBIDDEN', 4, operator('outsider'));
  cli(['users', 'list'], 'FORBIDDEN', 4, { GIS_ADMIN_KEY_FILE: '' });
  assert.ok(Array.isArray(cli(['users', 'list'], 'OK', 0, operator('reader')).users));
  cli(['status'], 'FORBIDDEN', 4, operator('reader'));
  cli(['users', 'block', '--email', 'absent@example.test'], 'FORBIDDEN', 4, operator('reader'));
  cli(['users', 'list'], 'FORBIDDEN', 4, operator('writer'));
  cli(['users', 'block', '--email', 'absent@example.test'], 'NOT_FOUND', 3, operator('writer'));
  cli(['users', 'block', '--email', 'not-an-email'], 'INVALID_INPUT', 2);
  cli(['access', 'grant', 'places', '--email', 'absent@example.test'], 'INVALID_INPUT', 2);
  cli(['access', 'grant', 'absent', '--email', 'absent@example.test'], 'NOT_FOUND', 3);
  cli(['access', 'grant', 'private-places', '--email', 'absent@example.test', '--user-id', 'another'],
    'INVALID_INPUT', 2);
});

test('separate local accounts use one CLI and only their own credentials', () => {
  const accessContainer = compose('ps', '-q', 'access');
  const output = dockerJson('run', '--rm', '--network', `container:${accessContainer}`,
    '--mount', `type=bind,src=${process.env.GIS_TEST_RESULTS},dst=/root/input,readonly`,
    '--entrypoint', '/bin/sh', process.env.GIS_TEST_CLI_IMAGE, 'tests/cli-local-accounts.sh');
  const results = output.split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(results.map(({ code }) => code), ['OK', 'OK', 'FORBIDDEN', 'FORBIDDEN']);
});

test('delegated changes are audited under the authenticated local account', async () => {
  const email = 'audited@example.test';
  await register(email, password, 'Audit reader');
  const { userId } = cli(['access', 'grant', 'private-places', '--email', email], 'OK', 0,
    { ...operator('writer'), USER: 'operator', USERNAME: 'operator', LOGNAME: 'operator' });
  cli(['users', 'block', '--user-id', userId], 'OK', 0, operator('writer'));
  const changes = compose('logs', '--no-color', '--no-log-prefix', 'access').split(/\r?\n/)
    .filter((line) => line.startsWith('{"event":"access.change"'))
    .map((line) => JSON.parse(line)).filter((event) => event.userId === userId);
  assert.deepEqual(changes, [
    { event: 'access.change', actor: 'writer', operation: 'access grant', userId, publicationId: 'private-places' },
    { event: 'access.change', actor: 'writer', operation: 'users block', userId },
  ]);
});

test('a grant survives access service recreation and dependency outages fail closed', async () => {
  const email = 'persistent-private@example.test';
  await register(email, password);
  const cookie = await signIn(email, password);
  const options = { headers: { Cookie: cookie } };
  cli(['access', 'grant', 'private-places', '--email', email]);
  compose('up', '-d', '--no-deps', '--force-recreate', '--wait', 'access');
  assert.equal((await request(items, options)).status, 200);
  for (const service of ['postgres', 'access']) {
    compose('stop', service);
    try {
      const deniedIds = [];
      for (const requestOptions of [options, undefined]) {
        for (const path of [items, '/pygeoapi/features/collections?f=json', '/pygeoapi/features/openapi?f=json']) {
          const unavailable = await request(path, requestOptions);
          assert.equal(unavailable.status, 503, `${service}: ${path}`);
          assert.equal(unavailable.headers.get('cache-control'), 'no-store');
          assert.equal((await unavailable.json()).code, 'ServiceUnavailable');
          if (path === items) {
            const requestId = unavailable.headers.get('x-request-id');
            assert.match(requestId, /^[0-9a-f-]{36}$/i, `${service}: ${path}`);
            deniedIds.push(requestId);
          }
        }
      }
      const publicResponse = await request(publicItems, options);
      assert.equal(publicResponse.status, 200);
      const log = gatewayRecords(compose('logs', '--no-color', '--no-log-prefix', 'caddy'));
      for (const id of deniedIds) {
        assert.equal(log.get(id)?.publicationId, 'private-places');
        assert.equal(log.get(id)?.status, 503);
      }
      assert.equal(log.get(publicResponse.headers.get('x-request-id'))?.publicationId, 'places');
      cli(['users', 'list'], 'FAILED', 1);
    } finally {
      compose('up', '-d', '--wait', service);
    }
  }
  assert.equal((await request(items, options)).status, 200);
  assert.equal((await request('/command', { method: 'POST' })).status, 404);
  assert.equal((await request('/internal/authorize/private-places', options)).status, 404);
});

function freshGet(path, headers, expected, readBody = false) {
  return new Promise((resolve, reject) => {
    const req = get(new URL(path, gateway), { headers, agent: false, signal: AbortSignal.timeout(5000) }, (response) => {
      if (response.statusCode !== expected) {
        response.resume();
        reject(new Error(`${path}: expected ${expected}, received ${response.statusCode}`));
      } else if (readBody) {
        json(response).then(resolve, reject);
      } else {
        response.resume();
        resolve();
      }
    });
    req.on('error', reject);
  });
}

async function planPrivateConfig(edit, expected = 'OK', exitCode = 0) {
  const filename = process.env.GIS_TEST_CONFIG;
  const draft = parse(await readFile(filename, 'utf8'));
  edit(draft);
  const candidate = join(dirname(filename), 'publication-lifecycle.yaml');
  await writeFile(candidate, stringify(draft));
  return cli(['config', 'plan', candidate], expected, exitCode);
}

test('deleting and restoring a private publication drops its grants and keeps the source', async () => {
  const email = 'publication-restore@example.test';
  const other = 'other-private';
  await register(email, password);
  const cookie = await signIn(email, password);
  const token = await createToken(cookie, 'Publication lifecycle');
  const headers = bearer(token.secret).headers;
  cli(['access', 'grant', 'private-places', '--email', email]);
  cli(['access', 'grant', other, '--email', email]);
  await freshGet(items, headers, 200);
  const { currentVersion } = cli(['status']);

  const workingFile = process.env.GIS_TEST_CONFIG;
  const originalYaml = await readFile(workingFile, 'utf8');
  const reviewed = parse(originalYaml);
  delete reviewed.publications['private-places'];
  const reviewedFile = join(dirname(workingFile), 'reviewed-removal.yaml');
  const reviewedYaml = stringify(reviewed);
  await writeFile(reviewedFile, reviewedYaml);
  const { draftFile } = cli(['draft', 'access', workingFile, 'private-places', 'private']);
  cli(['draft', 'rebase', workingFile, reviewedFile]);
  const removal = cli(['config', 'plan', '--draft', workingFile]);
  assert.deepEqual(removal.removed, ['private-places']);
  assert.ok(removal.routesToClose.includes(new URL(privateCollection, gateway).href));
  assert.deepEqual(removal.publications.find(({ publicationId }) => publicationId === 'private-places'), {
    publicationId: 'private-places', previousUrl: new URL(privateCollection, gateway).href,
    newUrl: null, previousAccess: 'private', newAccess: null, personalGrants: 'delete',
  });
  await freshGet(items, headers, 200);

  cli(['config', 'apply', removal.planId]);
  assert.equal(await readFile(workingFile, 'utf8'), reviewedYaml);
  await assert.rejects(readFile(draftFile), { code: 'ENOENT' });
  for (const path of [items, privateCollection, `${privateCollection}/schema`, `${privateCollection}/queryables`]) {
    await freshGet(path, headers, 404);
  }
  const catalog = await freshGet('/pygeoapi/features/collections?f=json', headers, 200, true);
  assert.ok(!catalog.collections.some(({ id }) => id === 'private-places'));
  assert.ok(catalog.collections.some(({ id }) => id === other));
  const api = await freshGet('/pygeoapi/features/openapi?f=json', headers, 200, true);
  assert.ok(!Object.keys(api.paths).some((path) => path.startsWith('/collections/private-places')));
  cli(['access', 'grant', 'private-places', '--email', email], 'NOT_FOUND', 3);
  await freshGet(publicItems, {}, 200);

  const restore = cli(['config', 'plan', '--rollback-to', currentVersion]);
  assert.deepEqual(restore.added, ['private-places']);
  cli(['config', 'apply', restore.planId]);
  await writeFile(workingFile, originalYaml);
  await freshGet(items, headers, 403);
  cli(['access', 'grant', 'private-places', '--email', email]);
  assert.equal((await freshGet(items, headers, 200, true)).id, 'central');
  cli(['config', 'apply', removal.planId]);
  await freshGet(items, headers, 200);
  cli(['access', 'revoke', 'private-places', '--email', email]);
  cli(['access', 'revoke', other, '--email', email]);
});

test('a failed switch that would remove a publication keeps its data and grants', async () => {
  const email = 'failed-publication-removal@example.test';
  await register(email, password);
  const headers = { Cookie: await signIn(email, password) };
  cli(['access', 'grant', 'private-places', '--email', email]);
  const { currentVersion } = cli(['status']);
  const removal = await planPrivateConfig(({ auth, publications, server }) => {
    delete publications['private-places'];
    server.port = auth.mailpit_port;
  });
  cli(['config', 'apply', removal.planId], 'APPLY_FAILED', 6);
  assert.equal(cli(['status']).currentVersion, currentVersion);
  await freshGet(items, headers, 200);
  const catalog = await freshGet('/pygeoapi/features/collections?f=json', headers, 200, true);
  assert.ok(catalog.collections.some(({ id }) => id === 'private-places'));
  cli(['access', 'revoke', 'private-places', '--email', email]);
});

test('a database error deleting publication grants rolls back the candidate', async () => {
  const email = 'failed-grant-deletion@example.test';
  await register(email, password);
  const headers = { Cookie: await signIn(email, password) };
  cli(['access', 'grant', 'private-places', '--email', email]);
  const { currentVersion } = cli(['status']);
  const sql = (...args) => compose('exec', '-T', 'postgres', 'psql', '-X', '-v', 'ON_ERROR_STOP=1',
    '-U', 'gis', '-d', 'gis', ...args);
  sql('-c', `
    CREATE FUNCTION reject_test_grant_deletion() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'injected storage error'; RETURN NULL; END $$;
    CREATE TRIGGER reject_test_grant_deletion BEFORE DELETE ON publication_grant
      FOR EACH ROW EXECUTE FUNCTION reject_test_grant_deletion();
  `);
  try {
    const removal = await planPrivateConfig(({ publications }) => { delete publications['private-places']; });
    cli(['config', 'apply', removal.planId], 'APPLY_FAILED', 6);
    assert.equal(cli(['status']).currentVersion, currentVersion);
    await freshGet(items, headers, 200);
  } finally {
    sql('-c', 'DROP TRIGGER reject_test_grant_deletion ON publication_grant; DROP FUNCTION reject_test_grant_deletion()');
  }
  cli(['access', 'revoke', 'private-places', '--email', email]);
});

test('publication IDs preserve access on update and get fresh permissions after reuse', async () => {
  const email = 'publication-id-reuse@example.test';
  const publicationId = 'private-places';
  const other = 'other-private';
  const otherItems = '/pygeoapi/features/collections/other-private/items/central?f=json';
  await register(email, password);
  const cookie = await signIn(email, password);
  const headers = { Cookie: cookie };
  for (const id of [publicationId, other]) cli(['access', 'grant', id, '--email', email]);

  const start = await request('/mcp/web-map/v1/device', {
    method: 'POST', headers: { Origin: 'null' },
    body: new URLSearchParams({ publication_ids: [publicationId, other].join(',') }),
  });
  assert.equal(start.status, 200);
  const device = await start.json();
  const consent = new URL(device.verification_uri_complete);
  const page = await request(consent.pathname + consent.search, { headers });
  assert.equal(page.status, 200);
  const approval = new URLSearchParams([...(await page.text()).matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)]
    .map(([, name, value]) => [name, value]));
  approval.set('decision', 'allow');
  assert.equal((await request(consent.pathname, {
    method: 'POST', headers: { ...headers, Origin: gateway }, body: approval,
  })).status, 200);
  await setTimeout(device.interval * 1000);
  const poll = await request('/mcp/web-map/v1/token', {
    method: 'POST', headers: { Origin: 'null' }, body: new URLSearchParams({
      device_code: device.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }),
  });
  assert.equal(poll.status, 200);
  const grant = await poll.json();
  assert.deepEqual(grant.publication_ids, [publicationId, other]);
  const mapHeaders = { Authorization: 'Bearer ' + grant.access_token, Origin: 'null' };
  await freshGet(items, mapHeaders, 200);

  const { currentVersion } = cli(['status']);
  const changeSource = (draft, source) => {
    draft.sources = { [source]: Object.values(draft.sources)[0] };
    for (const entry of Object.values(draft.publications)) entry.source = source;
  };
  const workingFile = process.env.GIS_TEST_CONFIG;
  const originalYaml = await readFile(workingFile, 'utf8');
  const originalConfig = parse(originalYaml);
  const originalPublication = originalConfig.publications[publicationId];
  const settingsFile = join(dirname(workingFile), 'replace-publication.yaml');
  await writeFile(settingsFile, stringify({
    ...originalPublication, title: 'Updated private places',
    source_settings: originalConfig.sources[originalPublication.source],
  }));
  const edit = ['draft', 'publication', workingFile, publicationId, settingsFile];
  cli(edit, 'INVALID_CONFIG', 2);
  const { draftFile } = cli([...edit, '--replace']);
  const reviewed = parse(await readFile(draftFile, 'utf8'));
  assert.equal(reviewed.publications[publicationId].title, 'Updated private places');
  changeSource(reviewed, 'replacement');
  const reviewedFile = join(dirname(workingFile), 'reviewed-publication-update.yaml');
  await writeFile(reviewedFile, stringify(reviewed));
  cli(['draft', 'rebase', workingFile, reviewedFile]);
  const updated = cli(['config', 'plan', '--draft', workingFile]);
  const impact = updated.publications.find((entry) => entry.publicationId === publicationId);
  assert.equal(impact.personalGrants, 'preserve');
  assert.deepEqual(impact.targetChanges, ['source']);
  cli(['config', 'apply', updated.planId]);
  assert.equal(parse(await readFile(workingFile, 'utf8')).publications[publicationId].source, 'replacement');
  await freshGet(items, headers, 200);
  await freshGet(items, mapHeaders, 200);

  const removal = await planPrivateConfig((draft) => { delete draft.publications[publicationId]; });
  cli(['config', 'apply', removal.planId]);
  await freshGet(items, headers, 404);
  const reuse = await planPrivateConfig((draft) => changeSource(draft, 'reused'));
  cli(['config', 'apply', reuse.planId]);
  await freshGet(items, headers, 403);
  cli(['access', 'grant', publicationId, '--email', email]);
  await freshGet(items, headers, 200);
  await freshGet(items, mapHeaders, 401);
  await freshGet(otherItems, mapHeaders, 200);
  cli(['config', 'apply', cli(['config', 'plan', '--rollback-to', currentVersion]).planId]);
  await writeFile(workingFile, originalYaml);
  cli(['access', 'revoke', publicationId, '--email', email]);
  cli(['access', 'revoke', other, '--email', email]);
});

test('all publications can be removed together with auth and restored without their grants', async () => {
  const email = 'last-publication@example.test';
  await register(email, password);
  const headers = { Cookie: await signIn(email, password) };
  cli(['access', 'grant', 'private-places', '--email', email]);
  const { currentVersion } = cli(['status']);
  const removeAll = await planPrivateConfig((draft) => {
    draft.publications = {};
    delete draft.auth;
  });
  assert.deepEqual(removeAll.removed, ['registered-places', 'places', 'private-places', 'other-private']);
  assert.equal(removeAll.newUrl, null);
  cli(['config', 'apply', removeAll.planId]);
  assert.deepEqual((await freshGet('/pygeoapi/features/collections?f=json', {}, 200, true)).collections, []);
  await freshGet(publicItems, {}, 404);
  await freshGet(items, headers, 404);

  cli(['config', 'apply', cli(['config', 'plan', '--rollback-to', currentVersion]).planId]);
  await freshGet(publicItems, {}, 200);
  await freshGet(items, headers, 403);
});

test('rolling back a publication keeps the current account, token and grant revocation', async () => {
  const email = 'configuration-rollback@example.test';
  await register(email, password);
  const cookie = await signIn(email, password);
  cli(['access', 'grant', 'private-places', '--email', email]);
  const token = await createToken(cookie, 'Retained by config rollback');
  await freshGet(items, bearer(token.secret).headers, 200);

  const { currentVersion } = cli(['status']);
  const filename = process.env.GIS_TEST_CONFIG;
  const original = await readFile(filename, 'utf8');
  let update;
  try {
    await writeFile(filename, original.replace('title: Closed places', 'title: Renamed closed places'));
    update = cli(['config', 'plan', filename]);
  } finally {
    await writeFile(filename, original);
  }
  assert.deepEqual(update.changed, ['private-places']);
  assert.equal(update.publications.find(({ publicationId }) => publicationId === 'private-places').personalGrants, 'preserve');
  cli(['config', 'apply', update.planId]);
  await freshGet(items, bearer(token.secret).headers, 200);
  cli(['access', 'revoke', 'private-places', '--email', email]);
  cli(['users', 'block', '--email', email]);

  const rollback = cli(['config', 'plan', '--rollback-to', currentVersion]);
  cli(['config', 'apply', rollback.planId]);
  await freshGet(items, bearer(token.secret).headers, 403);
  cli(['users', 'unblock', '--email', email]);
  const listing = await freshGet('/api/auth/tokens', { Cookie: cookie }, 200, true);
  assert.equal(listing.tokens.some(({ id }) => id === token.id), true);
  await freshGet(items, bearer(token.secret).headers, 403);
  cli(['access', 'grant', 'private-places', '--email', email]);
  await freshGet(items, bearer(token.secret).headers, 200);
  cli(['access', 'revoke', 'private-places', '--email', email]);
});

test('an unavailable unchanged source does not block an access-only change or the saved OpenAPI', async () => {
  const filename = process.env.GIS_TEST_CONFIG;
  const source = join(dirname(filename), 'places.geojson');
  const moved = `${source}.test-backup`;
  const original = await readFile(filename, 'utf8');
  const updated = original.replace('[administrator@example.test]', '[administrator@example.test, another@example.test]');
  assert.notEqual(updated, original);
  await rename(source, moved);
  try {
    await writeFile(filename, updated);
    const plan = cli(['config', 'plan', filename]);
    assert.ok(plan.services.includes('access'));
    assert.ok(!plan.services.includes('pygeoapi'));
    cli(['config', 'apply', plan.planId]);
    const api = await freshGet('/pygeoapi/features/openapi?f=json', {}, 200, true);
    assert.ok(api.paths['/collections/places/items']);
    await freshGet(items, {}, 401);
  } finally {
    await rename(moved, source);
    await writeFile(filename, original);
  }
});

test('moving a private publication between provider instances preserves its URL, ID, and current grant', async () => {
  const filename = process.env.GIS_TEST_CONFIG;
  const draft = parse(await readFile(filename, 'utf8'));
  const platform = join(dirname(filename), 'provider-transfer.yaml');
  const integration = join(dirname(filename), 'provider-transfer-integration.yaml');
  const features = {
    type: 'pygeoapi',
    api: { protocol: 'features', scheme: 'http', port: 8082, base_path: '/', public_root: '/pygeoapi/features',
      links: 'canonical', readiness: '/openapi?f=json' },
  };
  const image = 'geopython/pygeoapi:0.24.0@sha256:a62895f2585ef1fcd1fc97ec35bf13177becc1334a622172a2c5c4d2145b8f0a';
  draft.providers[draft.publications['private-places'].provider] = { ...features, image };
  await writeFile(platform, stringify(draft));
  await writeFile(integration, stringify(features));
  cli(['config', 'apply', cli(['config', 'plan', platform]).planId]);
  const email = 'provider-transfer@example.test';
  await register(email, password);
  const cookie = await signIn(email, password);
  const { secret } = await createToken(cookie, 'Provider transfer');
  const { headers } = bearer(secret);
  cli(['access', 'grant', 'private-places', '--email', email]);
  assert.equal((await freshGet(items, headers, 200, true)).id, 'central');
  const { currentVersion: original } = cli(['status']);

  cli(['provider', 'add', 'dedicated', image, integration, platform]);
  const updated = parse(await readFile(platform, 'utf8'));
  updated.publications['private-places'].provider = 'dedicated';
  await writeFile(platform, stringify(updated));
  const transition = cli(['config', 'plan', platform]);
  assert.deepEqual(transition.publications.find(({ publicationId }) => publicationId === 'private-places'), {
    publicationId: 'private-places',
    previousUrl: new URL(privateCollection, gateway).href,
    newUrl: new URL(privateCollection, gateway).href,
    previousAccess: 'private', newAccess: 'private', personalGrants: 'preserve',
    targetChanges: ['provider'],
  });
  assert.ok(transition.services.includes('provider-dedicated'));
  cli(['config', 'apply', transition.planId]);

  await freshGet(items, {}, 401);
  assert.equal((await freshGet(items, headers, 200, true)).id, 'central');
  for (const authorized of [false, true]) {
    const authHeaders = authorized ? headers : {};
    const catalog = await freshGet('/pygeoapi/features/collections?f=json', authHeaders, 200, true);
    assert.equal(catalog.collections.some(({ id }) => id === 'private-places'), authorized);
    assert.ok(catalog.collections.some(({ id }) => id === 'places'));
    const api = await freshGet('/pygeoapi/features/openapi?f=json', authHeaders, 200, true);
    assert.equal(Boolean(api.paths['/collections/private-places/items']), authorized);
    assert.ok(api.paths['/collections/places/items']);
  }
  await freshGet('/pygeoapi/features/admin', headers, 404);
  cli(['provider', 'update', 'dedicated', platform,
    'docker.io/geopython/pygeoapi:0.24.0@sha256:a62895f2585ef1fcd1fc97ec35bf13177becc1334a622172a2c5c4d2145b8f0a']);
  assert.equal((await freshGet(items, headers, 200, true)).id, 'central');
  cli(['access', 'revoke', 'private-places', '--email', email]);
  await freshGet(items, headers, 403);
  cli(['config', 'apply', cli(['config', 'plan', '--rollback-to', original]).planId]);
  await freshGet(items, headers, 403);
});

test('delegated status reports the confirmed version while gateway routes are closed', async () => {
  const environment = { ...process.env, ...operator('agent'),
    GIS_STATE_DIR: join(process.env.GIS_TEST_RESULTS, 'delegated-status-without-local-state') };
  const { currentVersion } = cli(['status'], 'OK', 0, environment);
  const change = await planPrivateConfig(({ publications }) => {
    publications['private-places'].title = 'Renamed private places';
  });
  const worker = spawn(process.execPath, ['dist/cli.js', 'config', 'apply', change.planId, '--json'], { windowsHide: true });
  const done = once(worker, 'close');
  let output = '';
  worker.stdout.on('data', (chunk) => { output += chunk; });
  let during;
  for (let attempt = 0; attempt < 80 && worker.exitCode === null; attempt++) {
    const result = spawnSync(process.execPath, ['dist/cli.js', 'status', '--json'], {
      env: environment, encoding: 'utf8', windowsHide: true, timeout: 10_000,
    });
    assert.ifError(result.error);
    const reply = JSON.parse(result.stdout);
    if (reply.data.phase === 'switch' && reply.data.closedRoutes?.length) {
      during = reply.data;
      break;
    }
    await setTimeout(100);
  }
  const [exitCode] = await done;
  assert.equal(exitCode, 0, output);
  assert.equal(during?.currentVersion, currentVersion);
  assert.ok(during.closedRoutes.includes(new URL(privateCollection, gateway).href));
  const settled = cli(['status'], 'OK', 0, environment);
  assert.equal(settled.currentVersion, change.planId);
  assert.deepEqual(settled.closedRoutes, []);
});

test('the MCP catalog continues filtered pages against the current deployment on both versions', async () => {
  const { currentVersion } = cli(['status']);
  const ids = Array.from({ length: 21 }, (_, index) => `catalog-${String(index).padStart(2, '0')}`);
  const catalog = await planPrivateConfig(({ publications }) => {
    for (const id of [...ids].reverse()) publications[id] = { ...publications.places, title: `Catalog ${id}` };
  });
  cli(['config', 'apply', catalog.planId]);
  const list = (mcp, args) => mcp('tools/call', { name: 'list_publications', arguments: args });
  const pageIds = (page) => page.publications.map(({ id }) => id);
  const filters = { query: 'Catalog', protocol: 'features', provider: 'file-features' };
  try {
    const legacy = await connectMcp(gateway);
    const modern = connectModernMcp(gateway);
    const first = (await list(legacy, filters)).structuredContent;
    assert.deepEqual(pageIds(first), ids.slice(0, 20));
    const root = { protocol_root: gateway + '/pygeoapi/features', openapi_url: gateway + '/pygeoapi/features/openapi?f=json' };
    assert.deepEqual(first.protocol_roots, [root]);
    assert.equal(typeof first.next_cursor, 'string');
    assert.deepEqual((await list(modern, filters)).structuredContent, first);
    const final = (await list(modern, { cursor: first.next_cursor })).structuredContent;
    assert.deepEqual(pageIds(final), [ids[20]]);
    assert.deepEqual(final.protocol_roots, [root]);
    assert.equal(final.next_cursor, undefined);
    const small = (await list(legacy, { ...filters, limit: 1 })).structuredContent;
    assert.deepEqual(pageIds(small), [ids[0]]);
    assert.deepEqual(pageIds((await list(modern, { ...filters, limit: 100 })).structuredContent), ids);
    for (const mcp of [legacy, modern]) {
      assert.equal((await list(mcp, { limit: 101 })).isError, true);
      assert.equal((await list(mcp, { cursor: 'invalid' })).isError, true);
      assert.equal((await list(mcp, { cursor: small.next_cursor, query: 'changed' })).isError, true);
    }

    // Apply a visibility change between requests. The cursor retains its filter and page size.
    const changed = await planPrivateConfig(({ publications }) => {
      for (const id of ids) publications[id] = { ...publications.places, title: `Catalog ${id}` };
      publications[ids[1]].access = 'private';
      publications[ids[2]].title = 'Revised Catalog title';
    });
    cli(['config', 'apply', changed.planId]);
    const next = { cursor: small.next_cursor };
    const continued = (await list(legacy, next)).structuredContent;
    assert.deepEqual(pageIds(continued), [ids[2]]);
    assert.equal(continued.publications[0].title, 'Revised Catalog title');
    assert.deepEqual((await list(modern, next)).structuredContent, continued);
  } finally {
    cli(['config', 'apply', cli(['config', 'plan', '--rollback-to', currentVersion]).planId]);
  }
});

test('MCP OAuth preserves an unpaired access token and keeps revocation disabled in an archived configuration', async () => {
  const pair = await mcpGrant('mcp-legacy-access@example.test');
  oauthSql(`UPDATE mcp_oauth_access SET grant_id = NULL WHERE hash = '${tokenDigest(pair.access_token)}'`);
  const path = join(process.env.GIS_REVISION_DIR, 'access.json');
  const current = await readFile(path, 'utf8');
  const { mcpRevocation: _revocation, ...archived } = JSON.parse(current);
  const recreate = () => compose('up', '-d', '--no-deps', '--force-recreate', '--wait', 'access');
  try {
    await writeFile(path, JSON.stringify(archived));
    recreate();
    const metadata = await (await request('/.well-known/oauth-authorization-server')).json();
    assert.equal(metadata.revocation_endpoint, undefined);
    const response = await request('/api/auth/oauth/revoke', {
      method: 'POST', body: new URLSearchParams({ client_id: 'gis-platform-local', token: pair.access_token }),
    });
    assert.equal(response.status, 404);
    await assertMcpStatus(pair.access_token, 200);
    expireMcpAccess(pair.access_token);
    await assertMcpStatus(pair.access_token, 401);
  } finally {
    await writeFile(path, current);
    recreate();
  }
});

test('MCP OAuth still signs in an existing account when self-registration is disabled', async () => {
  const email = 'mcp-existing@example.test';
  await register(email, password);
  const { currentVersion } = cli(['status']);
  const plan = await planPrivateConfig(({ auth }) => { auth.registration_enabled = false; });
  cli(['config', 'apply', plan.planId]);
  try {
    const registration = await request('/account/register');
    assert.equal(registration.status, 404);
    assert.doesNotMatch(await (await request('/')).text(), /\/account\/register/);
    async function checkAnonymousChoices() {
      for (const mcp of [await connectMcp(gateway), connectModernMcp(gateway)]) {
        const catalog = await mcp('tools/call', { name: 'list_publications' });
        assert.doesNotMatch(JSON.stringify(catalog), /зарегистрироваться|\/account\/register/i);
        assert.match(catalog.structuredContent.sign_in_hint, /войти или продолжить анонимно/i);
      }
    }
    await checkAnonymousChoices();
    const manifest = join(process.env.GIS_STATE_DIR, 'mcp-runtime', 'mcp.json');
    const selected = await readFile(manifest, 'utf8');
    const { registrationEnabled: _, ...oldManifest } = JSON.parse(selected);
    await writeFile(manifest, JSON.stringify(oldManifest));
    try {
      await checkAnonymousChoices();
    } finally {
      await writeFile(manifest, selected);
    }
    const signup = await auth('sign-up/email', { email: 'mcp-disabled@example.test', password, name: 'Disabled' });
    assert.equal(signup.status, 400);
    const flow = await startMcpAuthorization(`${gateway}/mcp`, callback);
    const begin = await request(flow.authorizationUrl);
    assert.equal(begin.status, 200);
    const login = await begin.text();
    assert.match(login, /Sign in to authorize MCP/);
    assert.doesNotMatch(login, /\/account\/register/);
    const cookie = await signIn(email, password);
    const consent = await authorizeMcp(flow.authorizationUrl, cookie);
    assert.equal(consent.status, 303);
    const { access_token } = await flow.exchange(consent.headers.get('Location'));
    const headers = bearer(access_token).headers;
    for (const mcp of [await connectMcp(gateway, headers), connectModernMcp(gateway, headers)]) {
      assert.equal((await mcp('tools/call', describeCall('registered-places'))).structuredContent.id, 'registered-places');
    }
  } finally {
    cli(['config', 'apply', cli(['config', 'plan', '--rollback-to', currentVersion]).planId]);
  }
});
