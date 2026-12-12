import type { CandidateCreator, CandidateIdentityReview, IdentityMatchField, LocalIdentityEvidence } from "./contracts";
import { normalizeDOI, normalizeHTTPURL } from "./resolution";

export function comparableText(value: unknown): string | null {
  return typeof value === "string" && value.trim()
    ? value.trim().normalize("NFKC").toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "") || null
    : null;
}

export function publicationField(fields: Readonly<Record<string, unknown>>): "publisher" | "publicationTitle" {
  return comparableText(fields.publisher) ? "publisher" : "publicationTitle";
}

/** 保留明确空值和不可解析的人工输入，不能拿候选 DOI 代替本地快照。 */
export function doiSnapshot(value: unknown): string {
  return normalizeDOI(value) ?? (typeof value === "string" ? value.trim() : "");
}

function isbnCheckDigit(prefix: string): number {
  const sum = [...prefix].reduce((n, c, i) => n + Number(c) * (i % 2 ? 3 : 1), 0);
  return (10 - sum % 10) % 10;
}

/** 仅接受校验位正确的号码，ISBN-10 转成等价的 978 ISBN-13 后再比较。 */
export function isbnValues(value: unknown): readonly string[] {
  const numbers = new Set<string>();
  for (const raw of String(value ?? "").split(/[,;，；\n]+/)) {
    const group = raw.trim().replace(/^ISBN(?:-1[03])?\s*[:：]?\s*/i, "");
    const compact = group.replace(/[\s-]/g, "").toUpperCase();
    const entries = [10, 13].includes(compact.length) ? [compact] : group.split(/\s+/);
    for (const token of entries) {
      const code = token.replace(/-/g, "").toUpperCase();
      if (/^97[89]\d{10}$/.test(code) && isbnCheckDigit(code.slice(0, 12)) === Number(code[12])) {
        numbers.add(code);
      } else if (/^\d{9}[\dX]$/.test(code)) {
        const sum = [...code].reduce((n, c, i) => n + (c === "X" ? 10 : Number(c)) * (10 - i), 0);
        if (sum % 11 !== 0) continue;
        const prefix = "978" + code.slice(0, 9);
        numbers.add(prefix + isbnCheckDigit(prefix));
      }
    }
  }
  return [...numbers].sort();
}

export function isbnConflict(local: unknown, incoming: unknown): boolean {
  const existing = isbnValues(local);
  const returned = isbnValues(incoming);
  return existing.length > 0 && returned.length > 0 && !existing.some(value => returned.includes(value));
}

export function localIdentifiers(fields: Readonly<Record<string, unknown>>) {
  return {
    originalDOI: doiSnapshot(fields.DOI),
    localIdentifiers: isbnValues(fields.ISBN).map(value => ({ type: "isbn", value })),
  };
}

export function identityYear(value: unknown): string | null {
  return /(?:^|\D)((?:1[5-9]|20)\d{2})(?:\D|$)/.exec(String(value ?? ""))?.[1] || null;
}

export function creatorNames(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const creator = entry as Record<string, unknown>;
    const name = creator.name ?? [creator.firstName, creator.lastName].filter(Boolean).join(" ") ?? creator.lastName;
    const normalized = comparableText(name);
    return normalized ? [normalized] : [];
  }))].sort();
}

function sourceField(field: IdentityMatchField): string {
  return field === "creator" ? "creators" : field === "year" ? "date" : field;
}

function evidenceValue(field: IdentityMatchField, value: unknown): string | readonly string[] | null {
  if (field === "creator") return creatorNames(value);
  if (field === "year") return identityYear(value);
  if (field === "url") return normalizeHTTPURL(value);
  return comparableText(value);
}

export function createLocalIdentityEvidence(
  fields: Readonly<Record<string, unknown>>,
  matchedFields: readonly IdentityMatchField[],
): readonly LocalIdentityEvidence[] {
  return Object.freeze(matchedFields.map((field) => {
    const key = field === "publisher" ? publicationField(fields) : sourceField(field);
    const value = evidenceValue(field, fields[key]);
    if (value === null || (Array.isArray(value) && value.length === 0)) throw new Error("身份匹配依据缺失");
    return Object.freeze({ field, value: Array.isArray(value) ? Object.freeze(value) : value,
      ...(field === "publisher" ? { sourceField: key as "publisher" | "publicationTitle" } : {}),
    });
  }));
}

/** 原确认绑定原依据；外部改变后不自动改用另一组匹配重新放行。 */
export function assertLocalIdentityEvidence(
  review: CandidateIdentityReview,
  current: Readonly<Record<string, unknown>>,
  appliedFields: ReadonlyMap<string, unknown>,
  appliedCreators?: readonly CandidateCreator[],
): void {
  const allowed = new Set(["title", "creator", "year", "publisher", "url"]);
  if (!Array.isArray(review.matchedFields) || review.matchedFields.length < 2
    || !review.matchedFields.includes("title") || new Set(review.matchedFields).size !== review.matchedFields.length
    || !Array.isArray(review.localEvidence) || review.localEvidence.length !== review.matchedFields.length) {
    throw new Error("组合身份确认缺少有效的本地依据，请重新预检并确认");
  }
  for (const [index, field] of review.matchedFields.entries()) {
    const entry = review.localEvidence[index];
    if (!allowed.has(field) || !entry || entry.field !== field
      || (field === "creator"
        ? !Array.isArray(entry.value) || entry.value.length === 0 || entry.value.some((value) => typeof value !== "string" || !value)
        : typeof entry.value !== "string" || !entry.value)
      || (field === "publisher" && entry.sourceField !== "publisher" && entry.sourceField !== "publicationTitle")) {
      throw new Error("组合身份确认的本地依据无效，请重新预检并确认");
    }
    if (field !== "publisher" && entry.sourceField !== undefined) {
      throw new Error("组合身份确认的依赖字段无效，请重新预检并确认");
    }
    const key = entry.sourceField || sourceField(field);
    const expected = field === "creator" && appliedCreators !== undefined
      ? creatorNames(appliedCreators)
      : appliedFields.has(key) ? evidenceValue(field, appliedFields.get(key)) : entry.value;
    if (JSON.stringify(evidenceValue(field, current[key])) !== JSON.stringify(expected)) {
      throw new Error("审核后身份匹配依据已变化，请重新预检并确认");
    }
  }
}
