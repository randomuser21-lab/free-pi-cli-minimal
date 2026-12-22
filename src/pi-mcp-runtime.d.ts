// Type surface for pi's internal mcp runtime module, resolved by the
// @freepi/pi-mcp-runtime tsconfig path alias.
declare module "@freepi/pi-mcp-runtime" {
  export class McpServerConnection {
    oauthSettings(): { clientName?: string; clientRegistration?: string; [key: string]: unknown };
  }
}
