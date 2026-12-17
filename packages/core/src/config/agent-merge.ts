import { oldProvider } from "./legacy.js";
import { isDeepStrictEqual as equal } from "node:util";
import {
  applyEdits, createScanner, findNodeAtLocation, getNodeValue, modify, parseTree, visit,
  type Node, type ParseError,
} from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import type { FileImage, Snapshot } from "./agent-files.js";

type Fields = Record<string, unknown>;
type Change = { path: string[]; original: unknown };

function conflict(): never { throw Error("changed"); }
function fields(value: unknown): value is Fields {
  return !!value && typeof value === "object" &&
    (Object.getPrototypeOf(value) === null || Object.getPrototypeOf(value) === Object.prototype);
}

// Revert only the delta introduced by the adapter. Arrays are atomic. A client
// changing the same value (including deleting it) requires manual review.
function revert(before: unknown, managed: unknown, live: unknown, changes: Change[], path: string[] = []): unknown {
  if (equal(before, managed)) return live;
  if (path.length && equal(managed, live) && (!fields(before) || !fields(managed))) {
    changes.push({ path, original: before });
    return before;
  }
  if (!fields(managed) || !fields(live) || (before !== undefined && !fields(before))) conflict();
  if (["dispatch", oldProvider.id].includes(path.at(-1)?.toLowerCase() ?? "")) conflict();
  const base = before ?? Object.create(null);
  const merged = Object.assign(Object.create(Object.getPrototypeOf(live)), live);
  for (const key of new Set([...Object.keys(base), ...Object.keys(managed)])) {
    const value = revert(base[key], managed[key], live[key], changes, [...path, key]);
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

function jsonTree(text: string) {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true, allowEmptyContent: true });
  if (errors.length || (tree && tree.type !== "object")) conflict();
  function check(node: Node) {
    if (node.type === "object") {
      const keys = new Set<string>();
      for (const prop of node.children ?? []) {
        const name = prop.children![0]!.value;
        if (name === "__proto__" || keys.has(name)) conflict();
        keys.add(name);
      }
    }
    node.children?.forEach(check);
  }
  if (tree) check(tree);
  return tree;
}

function comments(text: string) {
  const result: string[] = [];
  visit(text, { onComment(offset, length) { result.push(text.slice(offset, offset + length)); } }, { allowTrailingComma: true });
  return result;
}

// Delete just the property and its delimiter. A comment next to another
// setting must not vanish with the preceding property.
function removeProperty(text: string, value: Node) {
  const property = value.parent!;
  const siblings = property.parent!.children!;
  const pos = siblings.indexOf(property);
  const scan = createScanner(text, true);
  const end = property.offset + property.length;
  scan.setPosition(end);
  const edits = [];
  scan.scan();
  let stop = end;
  if (text[scan.getTokenOffset()] === ",") {
    const comma = scan.getTokenOffset();
    if (comma === end) stop++;
    else edits.push({ offset: comma, length: 1, content: "" });
  } else if (pos > 0) {
    const prev = siblings[pos - 1]!;
    scan.setPosition(prev.offset + prev.length);
    scan.scan();
    if (text[scan.getTokenOffset()] !== ",") conflict();
    edits.push({ offset: scan.getTokenOffset(), length: 1, content: "" });
  }
  let start = property.offset;
  const from = text.lastIndexOf("\n", start - 1) + 1;
  const to = text.indexOf("\n", stop);
  if (to !== -1 && !text.slice(from, start).trim() && !text.slice(stop, to).trim()) {
    start = from;
    stop = to + 1;
  }
  edits.push({ offset: start, length: stop - start, content: "" });
  return applyEdits(text, edits);
}

function jsonData(text: string): Fields {
  const tree = jsonTree(text);
  return tree ? getNodeValue(tree) : Object.create(null);
}

function jsonRestore(original: string, managed: string, live: string): string {
  const changes: Change[] = [];
  const source = jsonTree(original);
  const expected = revert(jsonData(original), jsonData(managed), jsonData(live), changes);
  let text = live;
  for (const change of changes) {
    const tree = jsonTree(text);
    if (!tree) conflict();
    const node = findNodeAtLocation(tree, change.path);
    const prior = source && findNodeAtLocation(source, change.path);
    if (node && change.original === undefined) text = removeProperty(text, node);
    else if (node && prior) {
      const literal = original.slice(prior.offset, prior.offset + prior.length);
      text = text.slice(0, node.offset) + literal + text.slice(node.offset + node.length);
    } else text = applyEdits(text, modify(text, change.path, change.original, {}));
  }
  if (!equal(jsonData(text), expected) || !equal(comments(text), comments(live))) conflict();
  return text;
}

const toml = (text: string) => parseToml(text, { integersAsBigInt: "asNeeded", unsafeKeyBehaviour: "throw" });

function codexRestore(original: string, managed: string, live: string): string {
  // Never edit a lookalike line in a multiline literal or a different table.
  if (/"""|'''/.test(live)) conflict();
  const changes: Change[] = [];
  const expected = revert(toml(original), toml(managed), toml(live), changes);
  const offset = Math.max(...["dispatch", oldProvider.id].map(id =>
    managed.lastIndexOf("[model_providers." + id + "]")));
  if (offset < 0) conflict();
  const table = managed.slice(offset).trimEnd();
  const start = live.indexOf(table);
  if (start < 0 || start !== live.lastIndexOf(table)) conflict();
  let text = live.slice(0, start) + live.slice(start + table.length);
  for (const { path, original: previous } of changes) {
    if (path[0] === "model_providers") continue;
    const name = path[0]!;
    if (path.length !== 1 || !["model_provider", "model", "review_model", "model_context_window"].includes(name)) conflict();
    const literal = /"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'|[-+\w]+/.source;
    const row = new RegExp('^([ \\t]*(?:' + name + '|"' + name + '"|\\x27' + name +
      '\\x27)[ \\t]*=[ \\t]*)(' + literal + ')(?=[ \\t]*(?:#|$))', "m");
    const match = row.exec(text);
    const section = text.search(/^[ \t]*\[/m);
    if (!match || (section >= 0 && match.index > section)) conflict();
    const oldLiteral = row.exec(original)?.[2];
    if (previous !== undefined && !oldLiteral) conflict();
    text = text.replace(row, (_, prefix) => previous === undefined ? "" : prefix + oldLiteral);
  }
  if (!equal(toml(text), expected)) conflict();
  return text;
}

function assignments(text: string) {
  const found = new Map<string, { offset: number; prefix: string; value: string }>();
  let offset = 0;
  for (const line of text.split("\n")) {
    if (!/^[ \t]*(?:#|\r?$)/.test(line)) {
      // Multiline assignments and ambiguous escaping need a dedicated parser.
      const match = /^([ \t]*(?:export[ \t]+)?([\w.-]+)(?:[ \t]*=[ \t]*|:[ \t]+))("[^\r\n"]*"|'[^\r\n']*'|[^'"#\x60\r\n]*?)[ \t]*(?:#.*)?\r?$/.exec(line);
      if (!match || found.has(match[2]!)) conflict();
      found.set(match[2]!, { offset, prefix: match[1]!, value: match[3]! });
    }
    offset += line.length + 1;
  }
  return found;
}

function dotenvRestore(original: string, managed: string, live: string) {
  const before = assignments(original), current = assignments(live);
  const edits = [];
  for (const [key, entry] of assignments(managed)) {
    const previous = before.get(key);
    if (entry.value === previous?.value) continue;
    const row = current.get(key);
    if (!row || row.value !== entry.value) conflict();
    edits.push({ offset: row.offset, length: row.prefix.length + row.value.length,
      content: previous ? row.prefix + previous.value : "" });
  }
  return applyEdits(live, edits);
}

// Replaying the adapter also catches fields it explicitly sets even when the
// first configured value happened to equal the user's original setting.
export function sameSettings(name: string, generated: string, current: string) {
  if (generated === current) return true;
  const a = generated.replace(/^\uFEFF/, ""), b = current.replace(/^\uFEFF/, "");
  if (/\.jsonc?$/.test(name)) return equal(jsonData(a), jsonData(b));
  if (name === ".codex/config.toml") return equal(toml(a), toml(b));
  if (name === ".gemini/.env") {
    const values = (text: string) => new Map([...assignments(text)].map(([key, row]) => [key, row.value]));
    return equal(values(a), values(b));
  }
  return false;
}

export function restoreExternalEdits(name: string, before: FileImage, managed: Snapshot, live: FileImage): FileImage {
  if (!live || live.mode !== managed.mode) conflict();
  const bom = live.text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const original = (before?.text ?? "").replace(/^\uFEFF/, "");
  const published = managed.text.replace(/^\uFEFF/, "");
  const current = live.text.slice(bom.length);
  const restore = /\.jsonc?$/.test(name) ? jsonRestore : name === ".codex/config.toml" ? codexRestore :
    name === ".gemini/.env" ? dotenvRestore : undefined;
  if (!restore) conflict();
  const result = restore(original, published, current);
  if (!before && (!result.trim() || (/\.jsonc?$/.test(name) && !comments(result).length && !Object.keys(jsonData(result)).length))) {
    return null;
  }
  return { text: bom + result, mode: before?.mode ?? live.mode };
}
