import type { AuxiliaryRole } from "../types.js";

const FRONTEND_KEYWORDS = /\b(?:tsx|jsx|css|tailwind|html|svg|ui|ux)\b|界面|样式|布局|动画|前端|按钮|弹窗|组件|配色|主题/i;

export function parseAuxiliaryKeywords(value: string): string[] {
  return value.split(/[,，]/).map(keyword => keyword.trim()).filter(Boolean);
}

export function auxiliaryKeywords(role: AuxiliaryRole): string[] {
  return role.matchKeywords?.flatMap(parseAuxiliaryKeywords) ?? [];
}

/** Return the trigger that matched the latest user text, in keyword order. */
export function matchAuxiliaryKeyword(role: AuxiliaryRole, text: string): string | undefined {
  const normalized = text.toLowerCase();
  if (role.kind === "frontend" && role.matchKeywords === undefined) {
    return FRONTEND_KEYWORDS.exec(normalized)?.[0];
  }
  if (role.kind !== "frontend" && role.kind !== "custom") return undefined;
  return auxiliaryKeywords(role).find(keyword => normalized.includes(keyword.toLowerCase()));
}
