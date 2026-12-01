export const webMapPath = '/mcp/web-map/v1';
export const webMapDescriptorPath = webMapPath + '/publications';
export const webMapDevicePath = webMapPath + '/device';
export const webMapTokenPath = webMapPath + '/token';
export const webMapConsentPath = webMapPath + '/consent';
export const webMapDeviceGrant = 'urn:ietf:params:oauth:grant-type:device_code';
export const webMapRefreshGrant = 'refresh_token';
export const publicationIdPattern = /^[a-z][a-z0-9-]{0,62}$/;
export const webMapTemplateTool = 'get_web_map_template';
export const webMapAssets = ['map.js', 'web-map-contract.js', 'web-map-vector.js', 'web-map-imagery.js', 'ogc-tiles-contract.js',
  'maplibre-gl.mjs', 'maplibre-gl-worker.mjs', 'maplibre-gl.css'] as const;
export const supportsWebMap = (protocol: string) => ['features', 'maps', 'tiles', 'mvt', 'dggs'].includes(protocol);

export type WebMapDescription = {
  version: 1;
  gateway: string;
  publication_ids: string[];
  center: [number, number];
  zoom: number;
};

export type MapBounds = [number, number, number, number];
export type WebMapPublication = {
  id: string; title: string; protocol: string; url: string; style_url?: string; bbox?: MapBounds;
};

export function webMapDescriptor({ id, title, protocol, url, protocol_metadata }: {
  id: string; title: string; protocol: string; url: string; protocol_metadata: { bbox: MapBounds };
}): WebMapPublication {
  const style = 'style_url' in protocol_metadata ? protocol_metadata.style_url : undefined;
  return { id, title, protocol, url, ...(typeof style === 'string' && { style_url: style }),
    ...(protocol === 'maps' && { bbox: protocol_metadata.bbox }) };
}
