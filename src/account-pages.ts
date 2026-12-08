import type { Express, Request } from 'express';
import { escapeHtml, navigationScriptSource, platformNavigation, type Navigation } from './platform-navigation.js';

const emailField = '<label>Email<input name="email" type="email" autocomplete="email" required></label>';
const passwordField = (name: string, label: string, autocomplete: string) =>
  `<label>${label}<input name="${name}" type="password" autocomplete="${autocomplete}" maxlength="128" required></label>`;
const nameField = '<label>Display name<input name="name" autocomplete="nickname" maxlength="120" required></label>';

function form(endpoint: string, fields: string, button: string, next?: string) {
  const continuation = next ? ` data-next="${escapeHtml(next)}"` : '';
  return `<form method="post" action="/api/auth/${endpoint}"${continuation}>${fields}<button>${button}</button></form>`;
}

export function loginForm(next?: string) {
  return form('sign-in/email', emailField + passwordField('password', 'Password', 'current-password'), 'Sign in', next) +
    '<p><a href="/account/forgot-password">Forgot password?</a></p>';
}

export function accountPagePolicy(callbackOrigin?: string) {
  const formAction = callbackOrigin ? `'self' ${callbackOrigin}` : "'self'";
  return `default-src 'none'; script-src 'self' ${navigationScriptSource}; style-src 'unsafe-inline'; connect-src 'self'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`;
}

export function page(title: string, content: string, script = false, navigation: Navigation = { path: '/account' }) {
  const heading = escapeHtml(title);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${heading} | GIS Platform</title>
<style>
  body{margin:0;background:#f4f6f5;color:#172822;font:1rem system-ui,sans-serif}
  main{max-width:36rem;margin:3rem auto;padding:0 1.25rem}
  nav{display:flex;align-items:center;gap:1rem;flex-wrap:wrap;margin-bottom:2rem} a{color:#215e4e}
  form,label{display:grid;gap:.5rem} form{max-width:24rem;gap:1rem}
  input,button{font:inherit;padding:.6rem;border:1px solid #74847f;border-radius:.25rem}
  button{justify-self:start;color:white;background:#245344;border-color:#245344;cursor:pointer}
  [role=status]{min-height:1.5em}
</style></head>
<body><main>${platformNavigation(navigation)}
<h1>${heading}</h1>${content}${script ? '<p role="status" aria-live="polite"></p><noscript>Enable JavaScript to submit this form.</noscript><script type="module" src="/account/form.js"></script>' : ''}
</main></body></html>`;
}

const formScript = (featuresRoot: string) => `
const status = document.querySelector('[role=status]');
const profile = document.querySelector('form[action="/api/auth/update-user"]');
if (profile) {
  fetch('/api/auth/get-session').then(async (response) => {
    if (!response.ok) throw new Error();
    const session = await response.json();
    if (!session) return location.assign('/account/login');
    profile.elements.namedItem('name').value = session.user.name;
    document.querySelector('#profile-email').textContent = session.user.email;
  }).catch(() => { status.textContent = 'The service is temporarily unavailable.'; });
}
for (const form of document.querySelectorAll('main > form[action^="/api/auth/"]')) form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = form.querySelector('button');
  button.disabled = true;
  status.textContent = '';
  try {
    const body = Object.fromEntries(new FormData(form));
    if (form.action.endsWith('/reset-password')) body.token = new URL(location.href).searchParams.get('token');
    const response = await fetch(form.action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      status.textContent = error.message || 'Request failed. Try again.';
      return;
    }
    if (form.action.endsWith('/sign-in/email')) location.assign(form.dataset.next || ${JSON.stringify(`${featuresRoot}/collections`)});
    else if (form.action.endsWith('/update-user')) {
      status.textContent = 'Display name updated.';
      const name = document.querySelector('[data-gis-user-name]');
      if (name) name.textContent = body.name.trim();
    }
    else if (form.action.endsWith('/change-password')) location.assign('/account/profile');
    else if (form.action.endsWith('/reset-password')) location.assign('/account/login');
    else if (form.action.endsWith('/request-password-reset')) {
      status.textContent = 'If the address is eligible, we sent a password reset link.';
    }
    else location.assign('/account/check-email');
  } catch {
    status.textContent = 'The service is temporarily unavailable.';
  } finally {
    button.disabled = false;
  }
});
`;

const tokenScript = `
const form = document.querySelector('form[action="/api/auth/tokens/create"]');
const status = document.querySelector('[role=status]');
const list = document.querySelector('#token-list');
const issued = document.querySelector('#issued-token');

async function refresh() {
  const response = await fetch('/api/auth/tokens');
  if (response.status === 401) return location.assign('/account/login');
  if (!response.ok) throw new Error('Could not load your tokens.');
  const { tokens } = await response.json();
  list.replaceChildren();
  for (const token of tokens) {
    const item = document.createElement('li');
    const expiry = new Date(token.expiresAt);
    item.textContent = token.name + (token.enabled ? ' · Expires ' + expiry.toLocaleString() : ' · Revoked');
    if (token.enabled && expiry > new Date()) {
      const button = document.createElement('button');
      button.textContent = 'Revoke';
      button.setAttribute('aria-label', 'Revoke ' + token.name);
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          await submit('/api/auth/tokens/revoke', { id: token.id });
          if (issued.dataset.id === token.id) clearSecret();
          await refresh();
          status.textContent = 'Token revoked.';
        } catch (error) {
          status.textContent = error.message;
          button.disabled = false;
        }
      });
      item.append(' ', button);
    }
    list.append(item);
  }
  if (tokens.length === 0) list.append(Object.assign(document.createElement('li'), { textContent: 'No tokens.' }));
}

async function submit(url, body) {
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || 'Could not manage your tokens.');
  }
  return response;
}

function clearSecret() {
  issued.hidden = true;
  issued.querySelector('input').value = '';
  delete issued.dataset.id;
}
window.addEventListener('pagehide', clearSecret);
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = form.querySelector('button');
  button.disabled = true;
  clearSecret();
  try {
    const response = await submit(form.action, { name: form.elements.namedItem('name').value });
    const { id, secret } = await response.json();
    issued.dataset.id = id;
    issued.querySelector('input').value = secret;
    issued.hidden = false;
    issued.querySelector('input').select();
    form.reset();
    await refresh();
    status.textContent = 'Token created.';
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
refresh().catch((error) => { status.textContent = error.message; });
`;

export function mountAccountPages(app: Express, featuresRoot: string | undefined, registrationEnabled: boolean,
  readAccounts: (req: Request) => Promise<Navigation['accounts']>) {
  const render = async (req: Request, title: string, content: string, script = false) =>
    page(title, content, script, { path: req.path, accounts: await readAccounts(req) });
  app.use('/account', (_req, res, next) => {
    res.set('Content-Security-Policy', accountPagePolicy());
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });
  app.get('/account', (_req, res) => res.redirect('/account/login'));
  app.get('/account/navigation', async (req, res) => {
    res.type('html').send(platformNavigation({ path: '/account/navigation', accounts: await readAccounts(req) }, false));
  });
  if (registrationEnabled) {
    app.get('/account/register', async (req, res) => res.send(await render(req, 'Register', form('sign-up/email',
      nameField + emailField + passwordField('password', 'Password', 'new-password'), 'Create account'), true)));
  }
  app.get('/account/login', async (req, res) => res.send(await render(req, 'Sign in', loginForm(req.query.return === '/' ? '/' : undefined), true)));
  app.get('/account/check-email', async (req, res) => res.send(await render(req, 'Check your email',
    '<p>If the address is eligible, we sent a link to confirm it.</p>')));
  app.get('/account/verified', async (req, res) => res.send(await (req.query.error
    ? render(req, 'Verification failed', '<p>Sign in to request a fresh verification link.</p>')
    : render(req, 'Email is verified', '<p>Your email address is ready to use.</p>'))));
  app.get('/account/profile', async (req, res) => res.send(await render(req, 'Profile',
    '<p id="profile-email"></p>' + form('update-user', nameField, 'Save name') +
    '<p><a href="/account/change-password">Change password</a> · <a href="/account/tokens">Personal tokens</a></p>', true)));
  app.get('/account/tokens', async (req, res) => res.send(await render(req, 'Personal tokens',
    form('tokens/create', '<label>Token name<input name="name" maxlength="120" required></label>', 'Create token') +
    '<p id="issued-token" hidden>Copy this secret now. It is shown once. <label>Token secret<input readonly></label></p>' +
    '<p role="status" aria-live="polite"></p><ul id="token-list"></ul>' +
    '<script type="module" src="/account/tokens.js"></script>')));
  app.get('/account/tokens.js', (_req, res) => res.type('js').send(tokenScript));
  app.get('/account/change-password', async (req, res) => res.send(await render(req, 'Change password', form('change-password',
    passwordField('currentPassword', 'Current password', 'current-password') +
    passwordField('newPassword', 'New password', 'new-password'), 'Change password'), true)));
  app.get('/account/forgot-password', async (req, res) => res.send(await render(req, 'Reset your password',
    form('request-password-reset', emailField, 'Send reset link'), true)));
  app.get('/account/reset-password', async (req, res) => res.send(await (typeof req.query.token === 'string' && req.query.token
    ? render(req, 'Choose a new password', form('reset-password',
      passwordField('newPassword', 'New password', 'new-password'), 'Save password'), true)
    : render(req, 'Reset link required', '<p><a href="/account/forgot-password">Request a password reset link</a>.</p>'))));
  app.get('/account/form.js', (_req, res) => res.type('js').send(formScript(featuresRoot ?? '/features')));
}
