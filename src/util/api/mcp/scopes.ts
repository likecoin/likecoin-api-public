import { ValidationError } from '../../ValidationError';

export const MCP_SCOPES = ['books:read', 'sales:read', 'books:write', 'books:publish'] as const;
export type McpScope = typeof MCP_SCOPES[number];
export const MCP_ENABLED_SCOPES: McpScope[] = ['books:read', 'sales:read'];
// Scopes which write stay behind a per-wallet allowlist, reads are open to any signed-in wallet.
export const MCP_ALLOWLISTED_SCOPES: McpScope[] = ['books:write', 'books:publish'];

export function parseScope(scope: string | undefined): McpScope[] {
  const requested = [...new Set(scope?.split(' ').filter(Boolean))] as McpScope[];
  if (!requested.length || !requested.every((s) => MCP_ENABLED_SCOPES.includes(s))) {
    throw new ValidationError('INVALID_SCOPE', 400);
  }
  return requested;
}
