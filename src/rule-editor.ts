import yaml from "js-yaml";

export type RuleInsertPosition = "top" | "before_match" | "before_rule" | "after_rule";

interface ParsedRuleLine {
  lineIndex: number;
  indent: string;
  normalizedValue: string;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = yaml.load(trimmed);
    if (typeof parsed === "string") return parsed.trim();
  } catch {
    // fallback to trimmed raw text
  }
  return trimmed;
}

function formatRuleYamlScalar(rule: string): string {
  const cleaned = rule.trim();
  // Quote if contains characters that YAML parsers could treat specially (e.g. `: `, `#`, leading quotes/brackets)
  const needsQuote =
    cleaned.includes(": ") ||
    cleaned.includes(" #") ||
    /^['"\[\]{}!&*?|>%@`]/.test(cleaned) ||
    cleaned.endsWith(":");
  if (!needsQuote) {
    return cleaned;
  }
  return JSON.stringify(cleaned);
}

function findRulesBlock(lines: string[]): {
  rulesHeaderIndex: number;
  blockEndIndex: number;
  defaultIndent: string;
  entries: ParsedRuleLine[];
} {
  let rulesHeaderIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^rules\s*:\s*(#.*)?$/.test(lines[i])) {
      rulesHeaderIndex = i;
      break;
    }
  }
  if (rulesHeaderIndex === -1) {
    throw new Error("Could not locate top-level `rules:` section in YAML config.");
  }

  let blockEndIndex = lines.length;
  for (let i = rulesHeaderIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    // Another top-level key (starts at column 0 and is not a list item `- `)
    if (/^[^\s-]/.test(line)) {
      blockEndIndex = i;
      break;
    }
  }

  const entries: ParsedRuleLine[] = [];
  let detectedIndent: string | null = null;

  for (let i = rulesHeaderIndex + 1; i < blockEndIndex; i++) {
    const m = lines[i].match(/^(\s*)-\s+(.+)$/);
    if (!m) continue;
    const indent = m[1];
    if (detectedIndent === null) detectedIndent = indent;
    const value = unquoteYamlScalar(m[2]);
    entries.push({ lineIndex: i, indent, normalizedValue: value });
  }

  return {
    rulesHeaderIndex,
    blockEndIndex,
    defaultIndent: detectedIndent ?? "  ",
    entries,
  };
}

export function addRuleLinePreservingComments(
  yamlText: string,
  rawRule: string,
  position: RuleInsertPosition = "top",
  anchor?: string
): { content: string; insertedLine: string; insertedAtLineNumber: number } {
  const rule = rawRule.trim();
  if (!rule || rule.includes("\n") || rule.includes("\r")) {
    throw new Error("Rule must be a single non-empty line.");
  }
  if (/^MATCH\s*,/i.test(rule)) {
    throw new Error("Refusing to add a duplicate MATCH rule; edit the existing MATCH rule instead.");
  }
  if (!rule.includes(",")) {
    throw new Error(`Rule "${rule}" does not look like a valid Clash/Mihomo rule (expected comma-separated fields).`);
  }

  const eol = yamlText.includes("\r\n") ? "\r\n" : "\n";
  const lines = yamlText.split(/\r?\n/);
  const { rulesHeaderIndex, blockEndIndex, defaultIndent, entries } = findRulesBlock(lines);

  const dup = entries.find((e) => e.normalizedValue === rule);
  if (dup) {
    throw new Error(`Rule already exists at line ${dup.lineIndex + 1}: ${rule}`);
  }

  let insertIndex: number;
  if (position === "top") {
    insertIndex = entries.length > 0 ? entries[0].lineIndex : rulesHeaderIndex + 1;
  } else if (position === "before_match") {
    const matchEntry = entries.find((e) => /^MATCH\s*,/i.test(e.normalizedValue));
    insertIndex = matchEntry ? matchEntry.lineIndex : blockEndIndex;
  } else {
    const needle = anchor?.trim();
    if (!needle) {
      throw new Error(`Parameter "anchor" is required when position is "${position}".`);
    }
    const exact = entries.find((e) => e.normalizedValue === needle);
    const partial = exact ?? entries.find((e) => e.normalizedValue.includes(needle));
    if (!partial) {
      throw new Error(`Anchor rule matching "${needle}" was not found in rules:.`);
    }
    insertIndex = position === "before_rule" ? partial.lineIndex : partial.lineIndex + 1;
  }

  const insertedLine = `${defaultIndent}- ${formatRuleYamlScalar(rule)}`;
  lines.splice(insertIndex, 0, insertedLine);

  return {
    content: lines.join(eol),
    insertedLine,
    insertedAtLineNumber: insertIndex + 1,
  };
}

export function deleteRuleLinePreservingComments(
  yamlText: string,
  rawRule: string
): { content: string; removedLine: string; removedLineNumber: number } {
  const rule = rawRule.trim();
  if (!rule) {
    throw new Error("Rule to delete must be non-empty.");
  }
  if (/^MATCH\s*,/i.test(rule)) {
    throw new Error("MATCH rule is protected and cannot be deleted.");
  }

  const eol = yamlText.includes("\r\n") ? "\r\n" : "\n";
  const lines = yamlText.split(/\r?\n/);
  const { entries } = findRulesBlock(lines);

  const target = entries.find((e) => e.normalizedValue === rule);
  if (!target) {
    throw new Error(`Exact rule not found in rules: "${rule}"`);
  }

  const [removedLine] = lines.splice(target.lineIndex, 1);
  return {
    content: lines.join(eol),
    removedLine,
    removedLineNumber: target.lineIndex + 1,
  };
}

export interface StaticRuleMatch {
  index: number;
  type: string;
  payload: string;
  proxy: string;
  matchKind: "exact" | "suffix" | "keyword" | "logic" | "rule_set_or_catchall";
}

export function matchDomainAgainstActiveRules(
  domain: string,
  rules: Array<Record<string, unknown>>
): {
  directMatches: StaticRuleMatch[];
  ruleSetsBeforeFirstMatch: Array<{ index: number; payload: string; proxy: string }>;
} {
  const target = domain.trim().toLowerCase().replace(/\.$/, "");
  const directMatches: StaticRuleMatch[] = [];
  const ruleSetsBeforeFirstMatch: Array<{ index: number; payload: string; proxy: string }> = [];

  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    const type = String(r.type ?? "");
    const payload = String(r.payload ?? "");
    const proxy = String(r.proxy ?? "");
    const pLower = payload.toLowerCase();

    if (type === "RuleSet" && directMatches.length === 0) {
      ruleSetsBeforeFirstMatch.push({ index: i, payload, proxy });
      continue;
    }

    if (type === "Domain" && pLower === target) {
      directMatches.push({ index: i, type, payload, proxy, matchKind: "exact" });
    } else if (
      type === "DomainSuffix" &&
      (target === pLower || target.endsWith(`.${pLower}`))
    ) {
      directMatches.push({ index: i, type, payload, proxy, matchKind: "suffix" });
    } else if (type === "DomainKeyword" && target.includes(pLower)) {
      directMatches.push({ index: i, type, payload, proxy, matchKind: "keyword" });
    } else if ((type === "AND" || type === "OR" || type === "NOT") && pLower.includes(target)) {
      directMatches.push({ index: i, type, payload, proxy, matchKind: "logic" });
    } else if (type === "Match") {
      directMatches.push({ index: i, type, payload: "MATCH", proxy, matchKind: "rule_set_or_catchall" });
    }
  }

  return { directMatches, ruleSetsBeforeFirstMatch };
}
