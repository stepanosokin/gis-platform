import assert from 'node:assert/strict';

export function assertLandingOpenApi(html, nameOrHref, expectedUrl, kind) {
  const rows = html.matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/g);
  const cells = /^\s*<th\b[^>]*>([\s\S]*?)<\/th>\s*<td\b[^>]*>([\s\S]*?)<\/td>\s*$/;
  const row = Array.from(rows).filter(([, attributes]) => !kind || attributes.includes(`class="${kind}"`))
    .map(([, , content]) => content.match(cells))
    .find((match) => match?.[1] === nameOrHref || match?.[1].includes(`href="${nameOrHref}"`));
  assert.ok(row, `Missing catalogue row for ${nameOrHref}`);
  if (expectedUrl) assert.equal(row[2], `<a href="${expectedUrl}">OpenAPI</a>`, nameOrHref);
  else assert.equal(row[2], '', nameOrHref);
}
