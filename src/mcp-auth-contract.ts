export const mcpAuthorizationMetadata = '/.well-known/oauth-authorization-server';
export const mcpProtectedResource = '/.well-known/oauth-protected-resource/mcp';
export const mcpAuthorizePath = '/account/oauth/authorize';
export const mcpTokenPath = '/api/auth/oauth/token';
export const mcpRevokePath = '/api/auth/oauth/revoke';
export const mcpReadScope = 'mcp:read';
export const mcpLoginTool = 'request_login';
export const mcpIdentityPath = '/internal/mcp/identity';
export const mcpIdentityHeader = 'X-GIS-MCP-Identity';
export const mcpLocalClient = 'gis-platform-local';
export const mcpOpaqueSecretPattern = /^[A-Za-z0-9_-]{43}$/;

export function mcpBearerToken(authorization: string | null | undefined) {
  const token = authorization && /^Bearer (\S+)$/i.exec(authorization)?.[1];
  return token && mcpOpaqueSecretPattern.test(token) ? token : undefined;
}
