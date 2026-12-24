import { parseDateOnlyUtc, parseExplicitTimestamp } from "./reference-time.js";

export const SOURCE_FIELD_VALIDATION_PROFILE = "t2k.source-field-validation.v1" as const;
export const SOURCE_FIELD_DATATYPES = [
  "string", "number", "integer", "boolean", "string_list",
  "date", "timestamp", "object", "array", "json",
] as const;
export type SourceFieldDatatype = (typeof SOURCE_FIELD_DATATYPES)[number];

export interface SourceFieldValidationProfile {
  profile: typeof SOURCE_FIELD_VALIDATION_PROFILE;
  enumMode: "partial" | "closed";
  /** Required for a closed map; distinguishes the strings "1"/"true" from numbers/booleans. */
  sourceDatatype?: SourceFieldDatatype;
  targetDatatype: SourceFieldDatatype;
  /** Only optional fields can explicitly retain source/canonical null. */
  allowNull?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function datatype(value: unknown): value is SourceFieldDatatype {
  return typeof value === "string" && (SOURCE_FIELD_DATATYPES as readonly string[]).includes(value);
}

export function sourceFieldValueMatchesDatatype(value: unknown, type: SourceFieldDatatype): boolean {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
    case "integer": return typeof value === "number" && Number.isSafeInteger(value);
    case "boolean": return typeof value === "boolean";
    case "string_list": return Array.isArray(value) && value.every(item => typeof item === "string");
    case "date": return typeof value === "string" && parseDateOnlyUtc(value) !== null;
    case "timestamp": return typeof value === "string" && parseExplicitTimestamp(value) !== null;
    case "object": return isRecord(value);
    case "array": return Array.isArray(value);
    // Inputs are already validated JSON snapshots. Null is controlled separately.
    case "json": return value !== undefined && value !== null;
  }
}

/** Return a diagnostic for an invalid static reviewed contract, never a raw source value. */
export function sourceFieldValidationContractError(field: {
  validation?: unknown;
  required?: unknown;
  valueMap?: unknown;
}): string | null {
  if (field.validation === undefined) return null;
  const v = field.validation;
  if (!isRecord(v) ||
      Object.keys(v).some(key => !["profile","enumMode","sourceDatatype","targetDatatype","allowNull"].includes(key)) ||
      v.profile !== SOURCE_FIELD_VALIDATION_PROFILE ||
      (v.enumMode !== "partial" && v.enumMode !== "closed") ||
      !datatype(v.targetDatatype) ||
      (v.sourceDatatype !== undefined && !datatype(v.sourceDatatype)) ||
      (v.allowNull !== undefined && typeof v.allowNull !== "boolean")) {
    return "Expected the supported source field validation profile and declared datatypes.";
  }
  if (field.required === true && v.allowNull === true) {
    return "A required field cannot allow null.";
  }
  if (!isRecord(field.valueMap)) return "A validated source field requires a JSON value map.";
  if (v.enumMode === "closed") {
    if (!["string","number","integer","boolean"].includes(String(v.sourceDatatype)) ||
        Object.keys(field.valueMap).length === 0) {
      return "A closed enum requires a declared primitive source datatype and nonempty value map.";
    }
    for (const key of Object.keys(field.valueMap)) {
      if (v.sourceDatatype === "boolean" && key !== "true" && key !== "false") {
        return "Closed boolean enum keys must be true or false.";
      }
      if (v.sourceDatatype === "number" || v.sourceDatatype === "integer") {
        const number = Number(key);
        if (String(number) !== key || !sourceFieldValueMatchesDatatype(number,v.sourceDatatype)) {
          return "Closed numeric enum keys must be exact canonical JSON number spellings.";
        }
      }
    }
  }
  if (Object.values(field.valueMap).some(value =>
      value === null ? v.allowNull !== true : !sourceFieldValueMatchesDatatype(value,v.targetDatatype as SourceFieldDatatype))) {
    return "Declared value map outputs must conform to the target datatype and null policy.";
  }
  return null;
}
