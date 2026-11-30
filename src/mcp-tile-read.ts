export function tileResult(value: Record<string, unknown>) {
  return { structuredContent: value, content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

export async function checkTile(response: Response, allowed: ReadonlySet<string>, emptyType?: string) {
  const media_type = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim();
  if (response.status === 204) return { empty: true, media_type: media_type && allowed.has(media_type) ? media_type : emptyType ?? null };
  if (response.status !== 200 || !media_type || !allowed.has(media_type) || !response.body) {
    await response.body?.cancel();
    throw new Error('Шлюз не вернул тайл поддерживаемого формата');
  }
  const reader = response.body.getReader();
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      if (chunk.value.byteLength) return { empty: false, media_type };
    }
  } finally {
    await reader.cancel();
  }
  throw new Error('Шлюз вернул пустой ответ с кодом HTTP 200 вместо тайла');
}
