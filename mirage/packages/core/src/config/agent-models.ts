// The picker and the writer must agree on the public slot ID, independent of display names.
export function supportsClaudeDesktopModel(id: string): boolean {
  return /^(?:anthropic\/)?claude-(?:opus|sonnet|haiku|fable)-[a-z0-9][a-z0-9.-]*$/.test(id);
}
