export const mcpAuthorizationMetadata = '/.well-known/oauth-authorization-server';
export const mcpProtectedResource = '/.well-known/oauth-protected-resource/mcp';
export const mcpAuthorizePath = '/account/oauth/authorize';
export const mcpTokenPath = '/api/auth/oauth/token';
export const mcpClientRegistrationPath = '/api/auth/oauth/register';
export const mcpRevokePath = '/api/auth/oauth/revoke';
export const mcpReadScope = 'mcp:read';
export const mcpReadSecurityScheme = { type: 'oauth2', scopes: [mcpReadScope] };
export const mcpOptionalReadSecurity = { securitySchemes: [{ type: 'noauth' }, mcpReadSecurityScheme] };
export const mcpLoginTool = 'request_login';
export const mcpIdentityPath = '/internal/mcp/identity';
export const mcpIdentityHeader = 'X-GIS-MCP-Identity';
export const publicationExchangePath = '/internal/mcp/publication-exchange';
export const publicationReaderPath = '/mcp/publication-reader.mjs';
export const publicationApiPath = '/publication-api';
export const publicationApiGrant = 'urn:gis:oauth:publication-exchange';
export const publicationApiScope = 'publication:read';
export const publicationApiTokenPrefix = 'gis-publication-';
export const mcpLocalClient = 'gis-platform-local';
export const mcpOpaqueSecretPattern = /^[A-Za-z0-9_-]{43}$/;

export function isPublicationApiToken(token: string) {
  return token.startsWith(publicationApiTokenPrefix) &&
    mcpOpaqueSecretPattern.test(token.slice(publicationApiTokenPrefix.length));
}

export function mcpBearerToken(authorization: string | null | undefined) {
  const token = authorization && /^Bearer (\S+)$/i.exec(authorization)?.[1];
  return token && mcpOpaqueSecretPattern.test(token) ? token : undefined;
}
