import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { accountPagePolicy, loginForm, page } from './account-pages.js';
import { escapeHtml } from './platform-landing.js';
import { publicationAccess, type PublicationReader } from './publication-access.js';
import { publicationBearer } from './personal-tokens.js';
import { publicationIdPattern, webMapConsentPath, webMapDeviceGrant, webMapDevicePath, webMapDescriptorPath, webMapPath,
  webMapRefreshGrant, webMapTokenPath, type WebMapPublication } from './web-map-contract.js';
import { createWebMapRequest, decideWebMapRequest, deviceCodePattern, pollWebMapRequest, readWebMapRequest,
  readWebMapToken, isWebMapToken, refreshNoncePattern, refreshWebMapGrant } from './web-map-grants.js';
import type { Publication } from './config.js';

type Session = { userId: string; sessionId: string };
type Settings = {
  origin: string;
  featuresRoot?: string;
  registrationEnabled: boolean;
  secret: string;
  publications: ReadonlyMap<string, WebMapPublication>;
  modes: ReadonlyMap<string, Publication['access']>;
  session(req: Request): Promise<Session | undefined>;
  reader(userId: string): Promise<PublicationReader | null>;
};

const requestIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const signaturePattern = /^[A-Za-z0-9_-]{43}$/;

function consentSignature(secret: string, session: Session, id: string, approved: string) {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['gis/web-map-consent/v1', session.sessionId, session.userId, id, approved])).digest();
}

export async function webMapTokenUser(pool: Pool, origin: string, token: string, publicationId: string) {
  return readWebMapToken(pool, origin + webMapPath, token, publicationId);
}

export function mountWebMapAccess(app: Express, pool: Pool, settings: Settings) {
  const { origin, publications, modes } = settings;
  const resource = origin + webMapPath;
  const form = express.urlencoded({ extended: false, limit: '4kb', parameterLimit: 5 });
  const render = (title: string, body: string, script = false) =>
    page(title, body, script, settings.featuresRoot, settings.registrationEnabled);
  const unavailable = (res: Response) => res.status(404).send(render('Запрос недоступен',
    '<p>Вернитесь к карте и запросите доступ снова.</p>'));
  const approvedBy = (ids: string[], reader: PublicationReader | null) => ids.filter((id) => {
    const mode = modes.get(id);
    return publications.has(id) && mode && mode !== 'public' && publicationAccess(mode, id, reader) === 200;
  });
  function postedByMap(req: Request) {
    return ['null', origin].includes(req.get('Origin') ?? '') && req.is('application/x-www-form-urlencoded');
  }
  app.post(webMapDevicePath, form, async (req, res) => {
    if (!postedByMap(req)) return res.status(403).end();
    const ids = typeof req.body?.publication_ids === 'string' ? req.body.publication_ids.split(',') : [];
    if (!ids.length || ids.length > 20 || ids.some((id: string) => !publicationIdPattern.test(id))) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    const request = await createWebMapRequest(pool, resource, [...new Set<string>(ids)]);
    if (!request) return res.status(503).json({ error: 'temporarily_unavailable' });
    const { id, ...device } = request;
    const uri = origin + webMapConsentPath;
    res.json({ ...device, verification_uri: uri, verification_uri_complete: uri + '?request=' + id });
  });
  app.post(webMapTokenPath, form, async (req, res) => {
    if (!postedByMap(req)) return res.status(403).end();
    if (req.body?.grant_type === webMapRefreshGrant) {
      const { refresh_token: refresh, refresh_nonce: nonce } = req.body;
      if (typeof refresh !== 'string' || typeof nonce !== 'string' || !refreshNoncePattern.test(nonce)) {
        return res.status(400).json({ error: 'invalid_request' });
      }
      const result = await refreshWebMapGrant(pool, resource, refresh, nonce, settings.secret);
      return res.status(result.error ? 400 : 200).json(result);
    }
    const code = req.body?.device_code;
    if (req.body?.grant_type !== webMapDeviceGrant || typeof code !== 'string' || !deviceCodePattern.test(code)) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    const result = await pollWebMapRequest(pool, resource, code, settings.secret);
    res.status(result.error ? 400 : 200).json(result);
  });

  app.use(webMapConsentPath, (_req, res, next) => {
    res.set('Content-Security-Policy', accountPagePolicy());
    res.set('Referrer-Policy', 'same-origin');
    next();
  });
  app.get(webMapConsentPath, async (req, res) => {
    const id = req.query.request;
    if (typeof id !== 'string' || !requestIdPattern.test(id)) return unavailable(res);
    const request = await readWebMapRequest(pool, resource, id);
    if (!request) return unavailable(res);
    const session = await settings.session(req);
    if (!session) return res.send(render('Войдите для доступа к карте', loginForm(webMapConsentPath + '?request=' + id), true));
    const ids = approvedBy(request.requested, await settings.reader(session.userId));
    const selected = ids.join(',');
    const signature = consentSignature(settings.secret, session, id, selected).toString('base64url');
    const listing = ids.length ? '<ul>' + ids.map((publicationId) =>
      '<li>' + escapeHtml(publications.get(publicationId)!.title) + '</li>').join('') + '</ul>'
      : '<p>Вам недоступны запрошенные публикации.</p>';
    const remaining = ids.length && ids.length < request.requested.length
      ? '<p>Часть запрошенных публикаций недоступна.</p>' : '';
    const allow = ids.length ? '<button name="decision" value="allow">Разрешить чтение</button>' : '';
    res.send(render('Доступ к карте', `<p>Сверьте этот код с кодом в карте.</p>
<p><strong id="gis-approval-code">${request.user_code}</strong></p>${listing}${remaining}
<form method="post" action="${webMapConsentPath}">
<input type="hidden" name="request" value="${id}">
<input type="hidden" name="publications" value="${selected}">
<input type="hidden" name="signature" value="${signature}">
${allow}<button name="decision" value="deny">Отказать</button></form>`));
  });
  app.post(webMapConsentPath, form, async (req, res) => {
    if (req.get('Origin') !== origin || !req.is('application/x-www-form-urlencoded')) return res.status(403).end();
    const { request: id, publications: selected, signature, decision } = req.body ?? {};
    if (typeof id !== 'string' || !requestIdPattern.test(id) || typeof selected !== 'string' ||
      typeof signature !== 'string' || !signaturePattern.test(signature) || !['allow', 'deny'].includes(decision)) {
      return unavailable(res);
    }
    const session = await settings.session(req);
    if (!session || !timingSafeEqual(consentSignature(settings.secret, session, id, selected),
      Buffer.from(signature, 'base64url'))) return unavailable(res);
    const approved = decision === 'allow' && selected ? approvedBy(selected.split(','), await settings.reader(session.userId)) : [];
    if (!await decideWebMapRequest(pool, resource, id, session, approved)) return unavailable(res);
    res.send(render(approved.length ? 'Чтение разрешено' : 'Доступ не предоставлен',
      '<p>Вернитесь к карте.</p>'));
  });

  app.get(webMapDescriptorPath + '/:id', async (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string') return res.status(404).end();
    const publication = publications.get(id);
    if (!publication) return res.status(404).end();
    const mode = modes.get(id);
    const token = publicationBearer(req);
    const userId = token && isWebMapToken(token) && await webMapTokenUser(pool, origin, token, id);
    if (!mode || !userId || publicationAccess(mode, id, await settings.reader(userId)) !== 200) return res.status(404).end();
    res.json(publication);
  });
}
