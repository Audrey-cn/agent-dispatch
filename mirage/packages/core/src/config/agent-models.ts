// Native IDs understood by legacy Claude Desktop profiles without an alias.
export const CLAUDE_DESKTOP_LIMIT = 200;
export function supportsClaudeDesktopModel(id: string): boolean {
  return /^(?:anthropic\/)?claude-(?:opus|sonnet|haiku|fable)-[a-z0-9][a-z0-9.-]*$/.test(id);
}
