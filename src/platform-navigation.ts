import { createHash } from 'node:crypto';

export function escapeHtml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export interface Navigation {
  path: string;
  accountOrigin?: string;
  accounts?: { registrationEnabled: boolean; user?: { name: string } };
}

export const navigationScript = `{
  const providerNavigation = document.querySelector('[data-gis-provider-navigation]');
  if (providerNavigation) {
    fetch('/account/navigation').then(async (response) => {
      if (!response.ok) return;
      const page = new DOMParser().parseFromString(await response.text(), 'text/html');
      const navigation = page.querySelector('nav');
      if (navigation) providerNavigation.replaceWith(navigation);
    }).catch(() => {});
  }
  document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!form.matches('[data-gis-sign-out]')) return;
    event.preventDefault();
    const button = form.querySelector('button');
    const error = form.querySelector('[role=alert]');
    button.disabled = true;
    error.hidden = true;
    try {
      const response = await fetch(form.action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      if (!response.ok) throw new Error();
      location.assign('/');
    } catch {
      error.hidden = false;
      button.disabled = false;
    }
  });
}`;

export const navigationScriptSource = `'sha256-${createHash('sha256').update(navigationScript).digest('base64')}'`;

export function platformNavigation({ path, accounts, accountOrigin }: Navigation, includeScript = true) {
  const accountLink = (target: string, label: string) =>
    `<a href="${escapeHtml(accountOrigin ? new URL(target, accountOrigin).href : target)}">${label}</a>`;
  const links = [];
  if (path !== '/') links.push('<a href="/">На главную</a>');
  if (accounts?.user) {
    links.push(`<span>Вход выполнен как <span data-gis-user-name>${escapeHtml(accounts.user.name)}</span></span>`);
    if (path !== '/account/profile') links.push(accountLink('/account/profile', 'Профиль'));
    links.push('<form method="post" action="/api/auth/sign-out" data-gis-sign-out><button>Выйти</button>' +
      '<span role="alert" hidden>Не удалось выйти. Попробуйте ещё раз.</span></form>');
  } else if (accounts) {
    if (path !== '/account/login') links.push(accountLink('/account/login?return=%2F', 'Войти'));
    if (accounts.registrationEnabled && path !== '/account/register') links.push(accountLink('/account/register', 'Регистрация'));
  }
  return links.length ? `<nav aria-label="Навигация GIS Platform" lang="ru">${links.join('\n')}</nav>` +
    (accounts?.user && includeScript ? `<script>${navigationScript}</script>` : '') : '';
}
