import assert from 'node:assert/strict';

function landingRow(html, nameOrHref, kind) {
  const rows = html.matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/g);
  const cells = /<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/g;
  const row = Array.from(rows).filter(([, attributes]) => !kind || attributes.includes(`class="${kind}"`))
    .map(([, , content]) => Array.from(content.matchAll(cells), ([, value]) => value))
    .find(([title]) => title === nameOrHref || title?.includes(`href="${nameOrHref}"`));
  assert.ok(row, `Missing catalogue row for ${nameOrHref}`);
  return row;
}

export function assertLandingOpenApi(html, nameOrHref, expectedUrl, kind) {
  const row = landingRow(html, nameOrHref, kind);
  assert.ok(row.length > 1, `Missing OpenAPI cell for ${nameOrHref}`);
  assert.equal(row.at(-1), expectedUrl ? `<a href="${expectedUrl}">OpenAPI</a>` : '', nameOrHref);
}

export function assertLandingPublication(html, href, provider, protocol, spec) {
  const row = landingRow(html, href);
  assert.equal(row.length, 4, `Expected four publication cells for ${href}`);
  assert.equal(row[1], provider, href);
  assert.ok(row[2].includes(`<a href="${spec}">${protocol}</a>`), href);
  return row[2];
}
