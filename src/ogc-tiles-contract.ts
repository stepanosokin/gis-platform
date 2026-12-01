const relation = 'http://www.opengis.net/def/rel/ogc/1.0/';
export const tilesRelation = relation + 'tilesets-vector';
export const tilingSchemeRelation = relation + 'tiling-scheme';
export const matrixSet = 'WebMercatorQuad';
export const matrixSetUri = 'http://www.opengis.net/def/tilematrixset/OGC/1.0/' + matrixSet;

export function isMatrixDefinition(address: URL, collection: URL) {
  const root = collection.pathname.slice(0, collection.pathname.lastIndexOf('/collections/'));
  return address.origin === collection.origin && !address.username && !address.password && !address.hash && !address.search &&
    ['TileMatrixSets', 'tileMatrixSets'].some((segment) => address.pathname === `${root}/${segment}/${matrixSet}`);
}

export const xyzTileJsonTemplate = (tileset: string) => tileset + '/{z}/{y}/{x}?f=mvt';
