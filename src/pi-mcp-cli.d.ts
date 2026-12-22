// Type surface for pi's internal mcp CLI module, resolved by the @freepi/pi-mcp-cli
// tsconfig path alias so the source wrapper does not hardcode a node_modules path.
declare module "@freepi/pi-mcp-cli" {
  export interface McpCommandOptions {
    cwd: string;
    agentDir: string;
    log?: (line: string) => void;
    error?: (line: string) => void;
  }
  export function runMcpCommand(args: string[], options: McpCommandOptions): Promise<number>;
}

declare module "@freepi/pi-mcp-runtime" {
  export const McpServerConnection: {
    prototype: { oauthSettings(): { clientName?: string; clientRegistration?: string }; branded?: boolean };
  };
}
