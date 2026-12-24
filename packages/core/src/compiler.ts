import { createHash } from "node:crypto";
import { canonicalJson, compareCanonicalStrings, stableJsonValue } from "./canonical-json.js";
export { canonicalJson, compareCanonicalStrings } from "./canonical-json.js";

import type { JsonObject } from "./types.js";
import { sourceFieldValidationContractError } from "./source-field-validation.js";
import {
  parseOntologyPackManifest,
  validateOntologyPackManifest,
  type OntologyPackManifest,
} from "./manifest.js";

export type PackCompilerDiagnosticLevel = "error" | "warning" | "review";

export interface PackCompilerDiagnostic {
  level: PackCompilerDiagnosticLevel;
  code: string;
  message: string;
  ontologyId?: string;
  path?: string;
}

export interface OntologyPackRequirement {
  ontologyId: string;
  version: string;
}

export interface CompiledOntologyDefinition {
  definitionKey: string;
  definitionKind:
    | "object_type"
    | "property"
    | "structural_relationship"
    | "canonical_link"
    | "context_dimension"
    | "source_mapping"
    | "authority_rule"
    | "event_type"
    | "reasoning_function"
    | "decision_template"
    | "normalization_rule"
    | "validation_rule"
    | "semantic_question";
  ontologyId: string;
  ontologyVersion: string;
  localId: string;
  inherited: boolean;
  body: JsonObject;
  contentHash: string;
}

export interface CompiledOntologyPack {
  ontologyId: string;
  ontologyVersion: string;
  manifestVersion: string;
  label: string;
  packKind: string;
  status: string;
  isRoot: boolean;
  dependencyOrder: number;
  contentHash: string;
}

export interface CompiledOntologyPackSet {
  status: "valid" | "invalid";
  mode: OntologyCompilationMode;
  resolutionHash: string;
  roots: OntologyPackRequirement[];
  packs: CompiledOntologyPack[];
  definitions: CompiledOntologyDefinition[];
  contextRequirements: Array<{
    id: string;
    ontologyId: string;
    requirement: string;
    sourceRequired: boolean;
    allowedValues: string[];
    description: string;
  }>;
  diagnostics: PackCompilerDiagnostic[];
}

export type OntologyCompilationMode = "authoring" | "deployment";

export interface CompileOntologyPackSetInput {
  manifests: unknown[];
  roots: OntologyPackRequirement[];
  /** Authoring can resolve drafts; deployment resolves accepted packs only. */
  mode?: OntologyCompilationMode;
  contextValues?: Record<string, unknown>;
  /** Indexes of persisted manifests accepted before strict schema validation. */
  legacyManifestIndexes?: number[];
}

interface SemanticVersion {
  major: string;
  minor: string;
  patch: string;
  prerelease: string | null;
}

export function semanticHash(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function parseSemanticVersion(value: string): SemanticVersion | null {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(
    value.trim()
  );

  if (
    !match ||
    match.slice(1, 4).some((part) => part && /^0\d/.test(part)) ||
    match[4]?.split(".").some((part) => !part || /^0\d+$/.test(part))
  ) {
    return null;
  }

  return {
    major: match[1],
    minor: match[2],
    patch: match[3] ?? "0",
    prerelease: match[4] ?? null,
  };
}

function compareSemanticVersions(left: string, right: string) {
  const parsedLeft = parseSemanticVersion(left);
  const parsedRight = parseSemanticVersion(right);

  if (!parsedLeft || !parsedRight) {
    return compareCanonicalStrings(left, right);
  }

  return compareParsedVersion(parsedLeft, parsedRight);
}

// Numeric identifiers have no leading zeros and may exceed Number.MAX_SAFE_INTEGER.
function compareVersionNumbers(left: string, right: string) {
  return left.length - right.length || compareCanonicalStrings(left, right);
}

function comparePrereleaseIdentifiers(left: string, right: string) {
  const leftParts = left.split(".");
  const rightParts = right.split(".");

  for (
    let index = 0;
    index < Math.max(leftParts.length, rightParts.length);
    index += 1
  ) {
    const leftPart = leftParts[index];
    const rightPart = rightParts[index];

    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;

    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);

    if (leftNumeric && rightNumeric) {
      return compareVersionNumbers(leftPart, rightPart);
    }
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;
    return compareCanonicalStrings(leftPart, rightPart);
  }

  return 0;
}

function compareParsedVersion(
  left: SemanticVersion,
  right: SemanticVersion
) {
  if (left.major !== right.major) {
    return compareVersionNumbers(left.major, right.major);
  }
  if (left.minor !== right.minor) {
    return compareVersionNumbers(left.minor, right.minor);
  }
  if (left.patch !== right.patch) {
    return compareVersionNumbers(left.patch, right.patch);
  }
  if (left.prerelease === right.prerelease) {
    return 0;
  }
  if (left.prerelease === null) {
    return 1;
  }
  if (right.prerelease === null) {
    return -1;
  }
  return comparePrereleaseIdentifiers(left.prerelease, right.prerelease);
}

function rangeIncludesPrereleaseForVersion(
  range: string,
  version: SemanticVersion
) {
  const candidates =
    range.match(/\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?/g) ?? [];

  return candidates.some((candidate) => {
    const parsed = parseSemanticVersion(candidate);
    return Boolean(
      parsed?.prerelease &&
        parsed.major === version.major &&
        parsed.minor === version.minor &&
        parsed.patch === version.patch
    );
  });
}

function testComparator(version: SemanticVersion, comparator: string) {
  const match = /^(>=|<=|>|<|=)?\s*(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)$/.exec(
    comparator.trim()
  );

  if (!match) {
    return false;
  }

  const target = parseSemanticVersion(match[2] ?? "");

  if (!target) {
    return false;
  }

  const comparison = compareParsedVersion(version, target);

  switch (match[1] ?? "=") {
    case ">":
      return comparison > 0;
    case ">=":
      return comparison >= 0;
    case "<":
      return comparison < 0;
    case "<=":
      return comparison <= 0;
    default:
      return comparison === 0;
  }
}

export function satisfiesOntologyVersionRange(
  versionValue: string,
  rangeValue: string
) {
  const version = parseSemanticVersion(versionValue);
  const range = rangeValue.trim();

  if (!version) {
    return false;
  }

  // Stable ranges do not select prerelease packs implicitly.
  if (version.prerelease && !rangeIncludesPrereleaseForVersion(range, version)) {
    return false;
  }

  if (!range || range === "*" || range.toLowerCase() === "latest") {
    return true;
  }

  if (range.startsWith("^")) {
    const minimum = parseSemanticVersion(range.slice(1));

    if (!minimum || compareParsedVersion(version, minimum) < 0) {
      return false;
    }

    if (minimum.major !== "0") {
      return version.major === minimum.major;
    }

    if (minimum.minor !== "0") {
      return version.major === "0" && version.minor === minimum.minor;
    }

    return (
      version.major === "0" &&
      version.minor === "0" &&
      version.patch === minimum.patch
    );
  }

  if (range.startsWith("~")) {
    const minimum = parseSemanticVersion(range.slice(1));

    return Boolean(
      minimum &&
        compareParsedVersion(version, minimum) >= 0 &&
        version.major === minimum.major &&
        version.minor === minimum.minor
    );
  }

  if (/^(?:>=|<=|>|<|=)/.test(range)) {
    return range
      .split(/\s+/)
      .filter(Boolean)
      .every((comparator) => testComparator(version, comparator));
  }

  return testComparator(version, range);
}

// A range in any other form matches no version at all.
function isSupportedVersionRange(rangeValue: string) {
  const range = rangeValue.trim();

  if (!range || range === "*" || range.toLowerCase() === "latest") {
    return true;
  }

  if (/^[\^~]/.test(range)) {
    return parseSemanticVersion(range.slice(1)) !== null;
  }

  const comparators = /^[<>=]/.test(range) ? range.split(/\s+/) : [range];
  return comparators.every(
    (comparator) =>
      parseSemanticVersion(comparator.replace(/^(?:>=|<=|>|<|=)/, "")) !== null
  );
}

function manifestIdentity(manifest: OntologyPackManifest) {
  return `${manifest.ontologyId}@${manifest.ontologyVersion}`;
}

function localObjectReference(ontologyId: string, objectId: string) {
  return `${ontologyId}:${objectId}`;
}

function resolveObjectReference(
  ontologyId: string,
  reference: string,
  objectDefinitions: Map<string, CompiledOntologyDefinition>
) {
  const localReference = localObjectReference(ontologyId, reference);

  if (objectDefinitions.has(localReference)) {
    return localReference;
  }

  return objectDefinitions.has(reference) ? reference : null;
}

function addDiagnostic(
  diagnostics: PackCompilerDiagnostic[],
  diagnostic: PackCompilerDiagnostic
) {
  if (
    !diagnostics.some(
      (existing) =>
        existing.code === diagnostic.code &&
        existing.message === diagnostic.message &&
        existing.ontologyId === diagnostic.ontologyId &&
        existing.path === diagnostic.path
    )
  ) {
    diagnostics.push(diagnostic);
  }
}

function asJsonObject(value: unknown): JsonObject {
  const normalized = stableJsonValue(value);
  return normalized && !Array.isArray(normalized) && typeof normalized === "object"
    ? normalized
    : { value: normalized };
}

function definition(
  input: Omit<CompiledOntologyDefinition, "contentHash">
): CompiledOntologyDefinition {
  return {
    ...input,
    contentHash: semanticHash(input.body),
  };
}

function buildDefinitions(
  manifests: OntologyPackManifest[],
  rootIdentities: Set<string>,
  diagnostics: PackCompilerDiagnostic[]
) {
  const definitions: CompiledOntologyDefinition[] = [];
  const objectDefinitions = new Map<string, CompiledOntologyDefinition>();
  const objectTypes = new Map<
    string,
    OntologyPackManifest["objectTypes"][number]
  >();

  for (const manifest of manifests) {
    const seenLocalObjectIds = new Set<string>();

    for (const objectType of manifest.objectTypes) {
      const objectReference = localObjectReference(
        manifest.ontologyId,
        objectType.id
      );

      if (seenLocalObjectIds.has(objectType.id)) {
        addDiagnostic(diagnostics, {
          level: "error",
          code: "duplicate_object_type",
          ontologyId: manifest.ontologyId,
          path: `objectTypes.${objectType.id}`,
          message: `Object type ${objectType.id} is declared more than once.`,
        });
        continue;
      }

      seenLocalObjectIds.add(objectType.id);
      const compiled = definition({
        definitionKey: objectReference,
        definitionKind: "object_type",
        ontologyId: manifest.ontologyId,
        ontologyVersion: manifest.ontologyVersion,
        localId: objectType.id,
        inherited: !rootIdentities.has(manifestIdentity(manifest)),
        body: asJsonObject(objectType),
      });
      objectDefinitions.set(objectReference, compiled);
      objectTypes.set(objectReference, objectType);
      definitions.push(compiled);

      const seenPropertyIds = new Set<string>();
      for (const property of objectType.properties) {
        if (seenPropertyIds.has(property.id)) {
          addDiagnostic(diagnostics, {
            level: "error",
            code: "duplicate_property",
            ontologyId: manifest.ontologyId,
            path: `objectTypes.${objectType.id}.properties.${property.id}`,
            message: `Property ${objectType.id}.${property.id} is declared more than once.`,
          });
          continue;
        }

        seenPropertyIds.add(property.id);
        definitions.push(
          definition({
            definitionKey: `${objectReference}.${property.id}`,
            definitionKind: "property",
            ontologyId: manifest.ontologyId,
            ontologyVersion: manifest.ontologyVersion,
            localId: `${objectType.id}.${property.id}`,
            inherited: !rootIdentities.has(manifestIdentity(manifest)),
            body: asJsonObject({ objectType: objectReference, ...property }),
          })
        );
      }
    }
  }

  const specializationEdges = new Map<string, string>();

  for (const manifest of manifests) {
    for (const objectType of manifest.objectTypes) {
      const objectReference = localObjectReference(
        manifest.ontologyId,
        objectType.id
      );

      if (objectType.specializes) {
        const target = resolveObjectReference(
          manifest.ontologyId,
          objectType.specializes,
          objectDefinitions
        );

        if (!target) {
          addDiagnostic(diagnostics, {
            level: "error",
            code: "unknown_specialization_target",
            ontologyId: manifest.ontologyId,
            path: `objectTypes.${objectType.id}.specializes`,
            message: `${objectReference} specializes unknown object type ${objectType.specializes}.`,
          });
        } else {
          specializationEdges.set(objectReference, target);
        }
      }

      if (objectType.replaces) {
        const target = resolveObjectReference(
          manifest.ontologyId,
          objectType.replaces,
          objectDefinitions
        );

        if (!target) {
          addDiagnostic(diagnostics, {
            level: "error",
            code: "unknown_replacement_target",
            ontologyId: manifest.ontologyId,
            path: `objectTypes.${objectType.id}.replaces`,
            message: `${objectReference} replaces unknown object type ${objectType.replaces}.`,
          });
        }

        if (!objectType.compatibilityNote) {
          addDiagnostic(diagnostics, {
            level: "error",
            code: "missing_compatibility_note",
            ontologyId: manifest.ontologyId,
            path: `objectTypes.${objectType.id}.compatibilityNote`,
            message: `${objectReference} declares a replacement without migration guidance.`,
          });
        }
      }
    }
  }

  // Resolve the complete specialization graph before checking mappings that
  // reference a type declared in another pack.
  for (const manifest of manifests) {
    const inherited = !rootIdentities.has(manifestIdentity(manifest));
    const relationshipKeys = new Set<string>();
    manifest.structuralRelationships.forEach((relationship, index) => {
      const source = resolveObjectReference(
        manifest.ontologyId,
        relationship.from,
        objectDefinitions
      );
      const target = resolveObjectReference(
        manifest.ontologyId,
        relationship.to,
        objectDefinitions
      );

      if (!source || !target) {
        addDiagnostic(diagnostics, {
          level: "error",
          code: "dangling_structural_relationship",
          ontologyId: manifest.ontologyId,
          path: `structuralRelationships.${index}`,
          message: `${relationship.from}.${relationship.property} references an unknown source or target object type.`,
        });
        return;
      }

      // Preserve the published relation key but compare resolved endpoints.
      const key = canonicalJson([source, relationship.property, target]);
      if (relationshipKeys.has(key)) {
        addDiagnostic(diagnostics, {
          level: "error",
          code: "duplicate_definition",
          ontologyId: manifest.ontologyId,
          path: `structuralRelationships.${index}`,
          message: `Relationship ${source}.${relationship.property} to ${target} is already declared.`,
        });
        return;
      }
      relationshipKeys.add(key);
      definitions.push(
        definition({
          definitionKey: `${manifest.ontologyId}:relation:${relationship.from}:${relationship.property}:${relationship.to}`,
          definitionKind: "structural_relationship",
          ontologyId: manifest.ontologyId,
          ontologyVersion: manifest.ontologyVersion,
          localId: `${relationship.from}.${relationship.property}`,
          inherited,
          body: asJsonObject({ ...relationship, from: source, to: target }),
        })
      );
    });

    const addCollection = <T extends object>(
      kind: CompiledOntologyDefinition["definitionKind"],
      values: T[],
      idFor: (value: T, index: number) => string
    ) => {
      values.forEach((value, index) => {
        const localId = idFor(value, index);
        definitions.push(
          definition({
            definitionKey: `${manifest.ontologyId}:${kind}:${localId}`,
            definitionKind: kind,
            ontologyId: manifest.ontologyId,
            ontologyVersion: manifest.ontologyVersion,
            localId,
            inherited,
            body: asJsonObject(value),
          })
        );
      });
    };

    addCollection(
      "canonical_link",
      manifest.canonicalLinks,
      (value) => String(value.link)
    );
    addCollection(
      "context_dimension",
      manifest.contextDimensions,
      (value) => String(value.id)
    );

    // Resolution metadata belongs to the compiled definition only. Keep the
    // normalized manifest unchanged for provenance and its source hash.
    const compiledMappings = [...manifest.sourceMappings];
    manifest.sourceMappings.forEach((mapping, mappingIndex) => {
      const fieldMappings = mapping.fieldMappings ?? [];
      const targetIdentity = mapping.targetIdentity ?? [];
      const acceptedAuthorityRefs = mapping.acceptedAuthorityRefs ?? [];
      if (new Set(acceptedAuthorityRefs).size !== acceptedAuthorityRefs.length) {
        addDiagnostic(diagnostics, {
          level: "error",
          code: "duplicate_source_mapping_authority_ref",
          ontologyId: manifest.ontologyId,
          path: `sourceMappings.${mappingIndex}.acceptedAuthorityRefs`,
          message: `Source mapping ${mapping.id} repeats an accepted authority reference after normalization.`,
        });
      }
      const executable =
        mapping.fieldMappings !== undefined ||
        mapping.mappingVersion !== undefined ||
        mapping.sourceSchemaVersion !== undefined ||
        mapping.targetIdentity !== undefined ||
        mapping.driftPolicy !== undefined ||
        mapping.lateArrivalPolicy !== undefined ||
        mapping.humanCheckpoint !== undefined ||
        mapping.replayable !== undefined;

      if (!executable) {
        addDiagnostic(diagnostics, {
          level: "review",
          code: "descriptive_source_mapping_not_executable",
          ontologyId: manifest.ontologyId,
          path: `sourceMappings.${mappingIndex}`,
          message: `Source mapping ${mapping.id} remains a descriptive v1 mapping and cannot be passed to the governed executor until migrated.`,
        });
      } else {
        const requiredExecutionFields: Array<[string, unknown]> = [
          ["sourceType", mapping.sourceType],
          ["sourceLocator", mapping.sourceLocator],
          ["authority", mapping.authority],
          ["reviewStatus", mapping.reviewStatus],
          ["mappingVersion", mapping.mappingVersion],
          ["sourceSchemaVersion", mapping.sourceSchemaVersion],
          ["fieldMappings", fieldMappings.length > 0],
          ["targetIdentity", targetIdentity.length > 0],
          ["driftPolicy", mapping.driftPolicy],
          ["lateArrivalPolicy", mapping.lateArrivalPolicy],
          ["humanCheckpoint", mapping.humanCheckpoint],
          ["replayable", typeof mapping.replayable === "boolean"],
        ];
        for (const [field, value] of requiredExecutionFields) {
          if (!value) {
            addDiagnostic(diagnostics, {
              level: "error",
              code: "incomplete_executable_source_mapping",
              ontologyId: manifest.ontologyId,
              path: `sourceMappings.${mappingIndex}.${field}`,
              message: `Executable source mapping ${mapping.id} requires ${field}.`,
            });
          }
        }
      }

      const targetObjectReference = resolveObjectReference(
        manifest.ontologyId,
        mapping.object,
        objectDefinitions
      );

      if (!targetObjectReference) {
        addDiagnostic(diagnostics, {
          level: executable ? "error" : "review",
          code: executable
            ? "dangling_source_mapping_object"
            : "dangling_descriptive_source_mapping_object",
          ontologyId: manifest.ontologyId,
          path: `sourceMappings.${mappingIndex}.object`,
          message: `Source mapping ${mapping.id} references unknown object type ${mapping.object}.`,
        });
      } else {
        // A property override is the same effective target on the child.
        // Never infer an id by splitting a string, as ids may contain dots.
        const propertyByAlias = new Map<string, string>();
        const propertyTypes = new Map<string, Set<string>>();
        const ambiguous = new Set<string>();
        const identityRefs = new Set<string>();
        const visitedObjects = new Set<string>();
        const targetId = objectTypes.get(targetObjectReference)!.id;
        let currentObjectReference: string | undefined = targetObjectReference;
        while (
          currentObjectReference &&
          !visitedObjects.has(currentObjectReference)
        ) {
          visitedObjects.add(currentObjectReference);
          const currentObject = objectTypes.get(currentObjectReference)!;
          for (const property of currentObject.properties) {
            const types = propertyTypes.get(property.id) ?? new Set<string>();
            types.add(property.valueType);
            propertyTypes.set(property.id, types);
            const aliases = [
              property.id,
              `${targetId}.${property.id}`,
              `${targetObjectReference}.${property.id}`,
              `${currentObject.id}.${property.id}`,
              `${currentObjectReference}.${property.id}`,
            ];
            for (const alias of aliases) {
              const existing = propertyByAlias.get(alias);
              if (existing && existing !== property.id) ambiguous.add(alias);
              else propertyByAlias.set(alias, property.id);
            }
          }
          for (const propertyReference of currentObject.identity) {
            identityRefs.add(propertyReference);
          }
          currentObjectReference = specializationEdges.get(currentObjectReference);
        }

        const declaredIdentityProperties = new Set<string>();
        for (const ref of identityRefs) {
          const id = propertyByAlias.get(ref);
          if (id && !ambiguous.has(ref)) declaredIdentityProperties.add(id);
        }
        const targetCounts = new Map<string, number>();
        const compiledFields = fieldMappings.map((fieldMapping, fieldIndex) => {
          const ref = fieldMapping.targetProperty;
          const id = propertyByAlias.get(ref);
          if (!id || ambiguous.has(ref)) {
            addDiagnostic(diagnostics, {
              level: "error",
              code: !id ? "unknown_source_mapping_property" : "ambiguous_source_mapping_property",
              ontologyId: manifest.ontologyId,
              path: `sourceMappings.${mappingIndex}.fieldMappings.${fieldIndex}.targetProperty`,
              message: `Source mapping ${mapping.id} targets ${!id ? "unknown" : "ambiguous"} property ${ref} on ${targetObjectReference}.`,
            });
            return fieldMapping;
          }
          if (fieldMapping.validation !== undefined) {
            const contractError = sourceFieldValidationContractError(fieldMapping);
            const types = propertyTypes.get(id);
            if (contractError || types?.size !== 1 || !types.has(fieldMapping.validation.targetDatatype)) {
              addDiagnostic(diagnostics,{
                level:"error", code:"invalid_source_field_validation",
                ontologyId:manifest.ontologyId,
                path:`sourceMappings.${mappingIndex}.fieldMappings.${fieldIndex}.validation`,
                message:contractError ?? "Validated target datatype must exactly match the unambiguous ontology property valueType.",
              });
            }
          }
          targetCounts.set(id, (targetCounts.get(id) ?? 0) + 1);
          const ancestorQualified =
            ref !== id && ref !== `${targetId}.${id}` && ref !== `${targetObjectReference}.${id}`;
          if (/[.:]/.test(id) || targetId.includes(":") || ancestorQualified) {
            return { ...fieldMapping, resolvedTargetProperty: id };
          }
          return fieldMapping;
        });
        if (mapping.fieldMappings) {
          compiledMappings[mappingIndex] = { ...mapping, fieldMappings: compiledFields };
        }

        for (const [canonicalProperty, count] of targetCounts) {
          if (count > 1) {
            addDiagnostic(diagnostics, {
              level: "error",
              code: "duplicate_source_mapping_target",
              ontologyId: manifest.ontologyId,
              path: `sourceMappings.${mappingIndex}.fieldMappings`,
              message: `Source mapping ${mapping.id} maps ${count} fields to ${canonicalProperty}; one canonical target may be mapped only once.`,
            });
          }
        }

        const canonicalIdentityProperties = new Set<string>();
        targetIdentity.forEach((propertyReference, identityIndex) => {
          const canonicalProperty = propertyByAlias.get(propertyReference);
          if (!canonicalProperty || ambiguous.has(propertyReference)) {
            addDiagnostic(diagnostics, {
              level: "error",
              code: !canonicalProperty
                ? "unknown_source_mapping_identity_property"
                : "ambiguous_source_mapping_identity_property",
              ontologyId: manifest.ontologyId,
              path: `sourceMappings.${mappingIndex}.targetIdentity.${identityIndex}`,
              message: `Source mapping ${mapping.id} identifies records with ${!canonicalProperty ? "unknown" : "ambiguous"} property ${propertyReference} on ${targetObjectReference}.`,
            });
            return;
          }

          if (!declaredIdentityProperties.has(canonicalProperty)) {
            addDiagnostic(diagnostics, {
              level: "error",
              code: "source_mapping_identity_not_declared_by_object",
              ontologyId: manifest.ontologyId,
              path: `sourceMappings.${mappingIndex}.targetIdentity.${identityIndex}`,
              message: `Identity property ${propertyReference} in source mapping ${mapping.id} is not declared as identity by ${targetObjectReference} or an inherited object type.`,
            });
          }
          if (canonicalIdentityProperties.has(canonicalProperty)) {
            addDiagnostic(diagnostics, {
              level: "error",
              code: "duplicate_source_mapping_identity",
              ontologyId: manifest.ontologyId,
              path: `sourceMappings.${mappingIndex}.targetIdentity.${identityIndex}`,
              message: `Source mapping ${mapping.id} declares alias-equivalent identity property ${propertyReference} more than once.`,
            });
          }
          canonicalIdentityProperties.add(canonicalProperty);

          const exactMappings = fieldMappings.filter(
            (fieldMapping) => fieldMapping.targetProperty === propertyReference
          );
          if (exactMappings.length !== 1) {
            addDiagnostic(diagnostics, {
              level: "error",
              code: "source_mapping_identity_not_exactly_mapped",
              ontologyId: manifest.ontologyId,
              path: `sourceMappings.${mappingIndex}.targetIdentity.${identityIndex}`,
              message: `Identity property ${propertyReference} in source mapping ${mapping.id} must have exactly one field mapping using the same property reference.`,
            });
          } else if (!exactMappings[0]?.required) {
            addDiagnostic(diagnostics, {
              level: "error",
              code: "source_mapping_identity_not_required",
              ontologyId: manifest.ontologyId,
              path: `sourceMappings.${mappingIndex}.fieldMappings`,
              message: `Identity property ${propertyReference} in source mapping ${mapping.id} must map from a required source field.`,
            });
          }
        });
      }

      if (mapping.replayable && !mapping.idempotencyPath) {
        addDiagnostic(diagnostics, {
          level: "error",
          code: "missing_source_mapping_idempotency_path",
          ontologyId: manifest.ontologyId,
          path: `sourceMappings.${mappingIndex}.idempotencyPath`,
          message: `Replayable source mapping ${mapping.id} requires an idempotencyPath.`,
        });
      }
    });

    manifest.eventTypes.forEach((eventType, eventIndex) => {
      if (
        !resolveObjectReference(
          manifest.ontologyId,
          eventType.createsOrUpdates,
          objectDefinitions
        )
      ) {
        addDiagnostic(diagnostics, {
          level: "error",
          code: "dangling_event_object",
          ontologyId: manifest.ontologyId,
          path: `eventTypes.${eventIndex}.createsOrUpdates`,
          message: `Event type ${eventType.id} creates or updates unknown object type ${eventType.createsOrUpdates}.`,
        });
      }
    });

    addCollection(
      "source_mapping",
      compiledMappings,
      (value) => String(value.id)
    );
    addCollection(
      "authority_rule",
      manifest.authorityModel,
      (value) => String(value.domain)
    );
    addCollection("event_type", manifest.eventTypes, (value) => String(value.id));
    addCollection(
      "reasoning_function",
      manifest.reasoningFunctions,
      (value) => String(value.id)
    );
    addCollection(
      "decision_template",
      manifest.decisionTemplates,
      (value) => String(value.id)
    );
    addCollection(
      "normalization_rule",
      manifest.normalizationRules.map((rule) => ({ rule })),
      (_value, index) => String(index + 1)
    );
    addCollection(
      "validation_rule",
      manifest.validationRules,
      (value) => String(value.id)
    );
    addCollection(
      "semantic_question",
      manifest.openSemanticQuestions,
      (value) => String(value.id)
    );
  }

  for (const start of specializationEdges.keys()) {
    const visited = new Set<string>();
    let current: string | undefined = start;

    while (current) {
      if (visited.has(current)) {
        addDiagnostic(diagnostics, {
          level: "error",
          code: "specialization_cycle",
          path: current,
          message: `Object specialization cycle detected at ${current}.`,
        });
        break;
      }

      visited.add(current);
      current = specializationEdges.get(current);
    }
  }

  for (const [childReference, parentReference] of specializationEdges) {
    const child = objectTypes.get(childReference);
    const childDefinition = objectDefinitions.get(childReference);
    if (!child || !childDefinition) continue;

    const lineageVisited = new Set([childReference]);
    let currentParent: string | undefined = parentReference;
    while (currentParent && !lineageVisited.has(currentParent)) {
      lineageVisited.add(currentParent);
      const parent = objectTypes.get(currentParent);
      if (!parent) break;
      for (const childProperty of child.properties) {
        const inheritedProperty = parent.properties.find(
          (property) => property.id === childProperty.id
        );
        if (!inheritedProperty) continue;
        if (childProperty.valueType !== inheritedProperty.valueType) {
          addDiagnostic(diagnostics, {
            level: "error",
            code: "incompatible_property_override",
            ontologyId: childDefinition.ontologyId,
            path: `objectTypes.${child.id}.properties.${childProperty.id}`,
            message: `${childReference} changes inherited property ${childProperty.id} from ${inheritedProperty.valueType} to ${childProperty.valueType}, which breaks substitutability with ${currentParent}.`,
          });
        }
        if (inheritedProperty.required && !childProperty.required) {
          addDiagnostic(diagnostics, {
            level: "error",
            code: "weakened_required_property",
            ontologyId: childDefinition.ontologyId,
            path: `objectTypes.${child.id}.properties.${childProperty.id}.required`,
            message: `${childReference} cannot make inherited required property ${childProperty.id} optional.`,
          });
        }
      }
      currentParent = specializationEdges.get(currentParent);
    }
  }

  const duplicateDefinitionKeys = new Set<string>();
  const seenDefinitionKeys = new Set<string>();

  for (const item of definitions) {
    if (seenDefinitionKeys.has(item.definitionKey)) {
      duplicateDefinitionKeys.add(item.definitionKey);
    }
    seenDefinitionKeys.add(item.definitionKey);
  }

  for (const duplicateKey of duplicateDefinitionKeys) {
    addDiagnostic(diagnostics, {
      level: "error",
      code: "duplicate_definition",
      path: duplicateKey,
      message: `Compiled definition key ${duplicateKey} is not unique.`,
    });
  }

  return definitions;
}

function isContextValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.length > 0;
  return value !== null && typeof value === "object" && Object.keys(value).length > 0;
}

function validateContextRequirements(
  manifests: OntologyPackManifest[],
  contextValues: Record<string, unknown>,
  diagnostics: PackCompilerDiagnostic[]
) {
  const requirements = manifests.flatMap((manifest) =>
    manifest.contextDimensions.map((dimension) => ({
      ...dimension,
      ontologyId: manifest.ontologyId,
    }))
  );
  const byDimensionId = new Map<string, string>();

  for (const requirement of requirements) {
    const { id, ontologyId, sourceRequired, allowedValues } = requirement;
    const path = `contextDimensions.${id}`;
    const constraints = canonicalJson({
      requirement: requirement.requirement,
      sourceRequired,
      allowedValues: [...allowedValues].sort(compareCanonicalStrings),
    });
    const existing = byDimensionId.get(id);
    if (existing && existing !== constraints) {
      addDiagnostic(diagnostics, {
        level: "review",
        code: "context_requirement_conflict",
        ontologyId,
        path,
        message: `Context dimension ${id} has incompatible requirements across packs.`,
      });
    } else if (!existing) {
      byDimensionId.set(id, constraints);
    }

    const qualified = `${ontologyId}:${id}`;
    const key = Object.hasOwn(contextValues, qualified) ? qualified : id;
    const present = Object.hasOwn(contextValues, key);
    const supplied = present ? contextValues[key] : undefined;
    const record = supplied && typeof supplied === "object" && !Array.isArray(supplied)
      ? supplied as Record<string, unknown>
      : null;
    const state = record && Object.hasOwn(record, "state") ? record.state : "known";
    const value = record ? (Object.hasOwn(record, "value") ? record.value : undefined) : supplied;
    const known = present && state === "known";
    const hasValue = isContextValue(value);
    const explicitAbsence = state === "unknown" || state === "withheld" || state === "not_applicable";

    // Explicit absence remains distinct for optional dimensions. It cannot
    // establish a required fact or carry a value past the allowed-values gate.
    if (requirement.requirement === "required" && (!known || !hasValue)) {
      addDiagnostic(diagnostics, {
        level: "error",
        code: "missing_required_context",
        ontologyId,
        path,
        message: `Required context dimension ${id} has no reviewed value.`,
      });
    }

    if (present && (known
      ? !hasValue || (allowedValues.length > 0 &&
          (typeof value !== "string" || !allowedValues.includes(value)))
      : !explicitAbsence || value != null)) {
      addDiagnostic(diagnostics, {
        level: "error",
        code: "invalid_context_value",
        ontologyId,
        path,
        message: `Context dimension ${id} has an unsupported state or value.`,
      });
    }

    if (sourceRequired && known) {
      const refs = record && Object.hasOwn(record, "sourceRefs") ? record.sourceRefs : null;
      if (!Array.isArray(refs) || refs.length === 0 ||
        Array.from(refs).some((ref) => typeof ref !== "string" || !ref.trim())) {
        addDiagnostic(diagnostics, {
          level: "error",
          code: "missing_context_source",
          ontologyId,
          path: `${path}.sourceRefs`,
          message: `Context dimension ${id} requires nonblank source references.`,
        });
      }
    }
  }

  return requirements;
}

export function compileOntologyPackSet(
  input: CompileOntologyPackSetInput
): CompiledOntologyPackSet {
  const diagnostics: PackCompilerDiagnostic[] = [];
  const requestedMode: unknown = input.mode;
  const mode: OntologyCompilationMode =
    requestedMode === undefined || requestedMode === "authoring"
      ? "authoring"
      : "deployment";
  if (
    requestedMode !== undefined &&
    requestedMode !== "authoring" &&
    requestedMode !== "deployment"
  ) {
    addDiagnostic(diagnostics, {
      level: "error",
      code: "invalid_compilation_mode",
      path: "mode",
      message:
        "Compilation mode must be authoring or deployment; invalid runtime values fail closed as deployment.",
    });
  }
  const parsedManifests: OntologyPackManifest[] = [];
  const identities = new Set<string>();
  const legacyManifestIndexes = new Set(input.legacyManifestIndexes ?? []);
  const roots = Array.from(
    new Map(
      input.roots.map((root) => [
        `${root.ontologyId}\u0000${root.version}`,
        { ontologyId: root.ontologyId, version: root.version },
      ])
    ).values()
  ).sort(
    (left, right) =>
      compareCanonicalStrings(left.ontologyId, right.ontologyId) ||
      compareCanonicalStrings(left.version, right.version)
  );

  input.manifests.forEach((rawManifest, index) => {
    const manifest = parseOntologyPackManifest(rawManifest, {
      allowLegacyT2kSchema: legacyManifestIndexes.has(index),
    });

    if (!manifest) {
      const [first] = validateOntologyPackManifest(rawManifest).errors;
      addDiagnostic(diagnostics, {
        level: "error",
        code: "invalid_manifest",
        path: `manifests.${index}${first ? first.path.replaceAll("/", ".") : ""}`,
        message: first
          ? `Manifest ${index + 1} ${first.path} ${first.message}.`
          : `Manifest ${index + 1} does not satisfy the T2K ontology-pack contract.`,
      });
      return;
    }

    const version = parseSemanticVersion(manifest.ontologyVersion);
    if (!version) {
      addDiagnostic(diagnostics, {
        level: "error",
        code: "invalid_ontology_version",
        ontologyId: manifest.ontologyId,
        path: `manifests.${index}.ontologyVersion`,
        message: "Expected a canonical ontology version without numeric leading zeros or empty components.",
      });
      return;
    }
    const identity = manifestIdentity(manifest);
    const versionKey = canonicalJson([manifest.ontologyId, version]);
    if (identities.has(versionKey)) {
      addDiagnostic(diagnostics, {
        level: "error",
        code: "duplicate_pack_version",
        ontologyId: manifest.ontologyId,
        path: identity,
        message: `Pack version ${identity} is supplied more than once.`,
      });
      return;
    }

    identities.add(versionKey);
    parsedManifests.push(manifest);
  });

  if (roots.length === 0) {
    addDiagnostic(diagnostics, {
      level: "error",
      code: "missing_roots",
      message: "At least one root ontology pack is required.",
    });
  }

  const catalog = new Map<string, OntologyPackManifest[]>();
  for (const manifest of parsedManifests) {
    catalog.set(
      manifest.ontologyId,
      [...(catalog.get(manifest.ontologyId) ?? []), manifest].sort((left, right) =>
        compareSemanticVersions(right.ontologyVersion, left.ontologyVersion)
      )
    );
  }

  const candidatesFor = (requirement: OntologyPackRequirement) =>
    (catalog.get(requirement.ontologyId) ?? []).filter(candidate =>
      satisfiesOntologyVersionRange(candidate.ontologyVersion, requirement.version) &&
      (mode !== "deployment" || candidate.status === "accepted"));
  type NeededPack = OntologyPackRequirement & { required: boolean; ancestors: string[] };
  // A dependency edge is not recursion depth. Use an explicit DFS worklist
  // and an undo log so a valid wide DAG does not fail at edge 257. Preserve
  // the existing deterministic preference for highest compatible versions
  // and optional dependencies, and keep a finite search-work budget.
  type Pending = { needed: NeededPack; next: Pending | null };
  type Choice = { needed: NeededPack; rest: Pending | null; candidates: OntologyPackManifest[]; nextIndex: number; undoMark: number };
  let resolutionSteps = 0;
  let resolutionBoundExceeded = false;
  const pendingList = (items: NeededPack[], tail: Pending | null = null) => {
    for (let index = items.length - 1; index >= 0; index--) tail = { needed: items[index]!, next: tail };
    return tail;
  };
  const search = (): Map<string, OntologyPackManifest> | null => {
    const selected = new Map<string, OntologyPackManifest>();
    const undo: string[] = [];
    const choices: Choice[] = [];
    let pending = pendingList(roots.map(root => ({ ...root, required: true, ancestors: [] })));
    const work = () => {
      if (++resolutionSteps <= 20_000) return true;
      resolutionBoundExceeded = true;
      return false;
    };
    const choose = (choice: Choice) => {
      const candidate = choice.candidates[choice.nextIndex++];
      if (!candidate) {
        if (choice.needed.required) return false;
        pending = choice.rest;
        return true;
      }
      if (!work()) return false;
      selected.set(candidate.ontologyId, candidate);
      undo.push(candidate.ontologyId);
      const dependencies = [...candidate.extends].sort((left,right) =>
        Number(right.required)-Number(left.required) || compareCanonicalStrings(left.ontologyId,right.ontologyId) ||
        compareCanonicalStrings(left.version,right.version)).map(dep => ({ ...dep, ancestors:[...choice.needed.ancestors,choice.needed.ontologyId] }));
      pending = pendingList(dependencies, choice.rest);
      return true;
    };
    const canChoose = (choice: Choice) => choice.nextIndex < choice.candidates.length + Number(!choice.needed.required);
    const backtrack = () => {
      while (choices.length && !resolutionBoundExceeded) {
        const choice = choices[choices.length-1]!;
        while (undo.length > choice.undoMark) selected.delete(undo.pop()!);
        if (!canChoose(choice)) { choices.pop(); continue; }
        return choose(choice);
      }
      return false;
    };
    while (pending && !resolutionBoundExceeded) {
      if (!work()) return null;
      const { needed, next: rest } = pending;
      const existing = selected.get(needed.ontologyId);
      if (needed.ancestors.includes(needed.ontologyId)) {
        if (!needed.required) pending = rest;
        else if (!backtrack()) return null;
        continue;
      }
      if (existing) {
        if (satisfiesOntologyVersionRange(existing.ontologyVersion, needed.version) || !needed.required) pending = rest;
        else if (!backtrack()) return null;
        continue;
      }
      const choice: Choice = { needed, rest, candidates: candidatesFor(needed), nextIndex: 0, undoMark: undo.length };
      if (!canChoose(choice)) {
        if (!backtrack()) return null;
        continue;
      }
      if (choice.candidates.length + Number(!needed.required) > 1) choices.push(choice);
      if (!choose(choice)) return null;
    }
    return resolutionBoundExceeded ? null : selected;
  };
  const resolved = search();
  if (resolutionBoundExceeded) addDiagnostic(diagnostics,{level:"error",code:"dependency_resolution_budget_exceeded",
    message:"Ontology dependency search exceeded its bounded resolution budget."});
  const chooseManifest = (requirement: OntologyPackRequirement) => {
    if (resolved) {
      const selected = resolved.get(requirement.ontologyId);
      return selected && satisfiesOntologyVersionRange(selected.ontologyVersion,requirement.version) ? selected : null;
    }
    // Retain the existing diagnostic trace for an unsatisfiable input.
    return candidatesFor(requirement)[0] ?? null;
  };

  const ordered: OntologyPackManifest[] = [];
  const visited = new Set<string>();
  const visiting: string[] = [];

  type Visit = { requirement: OntologyPackRequirement; requiredBy: string | null; required: boolean } | { exit: OntologyPackManifest };
  const visits: Visit[] = [...roots].reverse().map(requirement => ({ requirement, requiredBy: null, required: true }));
  while (!resolutionBoundExceeded && visits.length) {
    const frame = visits.pop()!;
    if ("exit" in frame) {
      visiting.pop();
      visited.add(manifestIdentity(frame.exit));
      ordered.push(frame.exit);
      continue;
    }
    const { requirement, requiredBy, required } = frame;
    const manifest = chooseManifest(requirement);

    if (!manifest) {
      if (!isSupportedVersionRange(requirement.version)) {
        addDiagnostic(diagnostics, {
          level: required ? "error" : "warning",
          code: "unsupported_version_range",
          ontologyId: requirement.ontologyId,
          message: `${requiredBy ?? "Root resolution"} requires ${requirement.ontologyId} at ${requirement.version}, but this form of version range is not supported. Use 1.2.0, ^1.2.0, ~1.2.0, >=1.2.0 <2.0.0 or *.`,
        });
        continue;
      }

      const compatibleUnaccepted =
        mode === "deployment" &&
        (catalog.get(requirement.ontologyId) ?? []).some(
          (candidate) =>
            candidate.status !== "accepted" &&
            satisfiesOntologyVersionRange(
              candidate.ontologyVersion,
              requirement.version
            )
        );
      const code = compatibleUnaccepted
        ? requiredBy === null
          ? "unaccepted_root_pack"
          : required
            ? "unaccepted_dependency"
            : "unaccepted_optional_dependency"
        : required
          ? "missing_dependency"
          : "missing_optional_dependency";
      addDiagnostic(diagnostics, {
        level: required ? "error" : "warning",
        code,
        ontologyId: requirement.ontologyId,
        message: compatibleUnaccepted
          ? `${requiredBy ?? "Root resolution"} requires ${requirement.ontologyId} at ${requirement.version}, but deployment mode permits accepted packs only.`
          : `${requiredBy ?? "Root resolution"} requires ${requirement.ontologyId} at ${requirement.version}, but no compatible version is available.`,
      });
      continue;
    }

    const identity = manifestIdentity(manifest);
    const cycleIndex = visiting.indexOf(identity);

    if (cycleIndex >= 0) {
      addDiagnostic(diagnostics, {
        level: "error",
        code: "dependency_cycle",
        ontologyId: manifest.ontologyId,
        message: `Ontology dependency cycle: ${[
          ...visiting.slice(cycleIndex),
          identity,
        ].join(" -> ")}.`,
      });
      continue;
    }

    if (visited.has(identity)) {
      continue;
    }

    visiting.push(identity);
    visits.push({ exit: manifest });
    const dependencies = [...manifest.extends].sort(
      (left, right) => compareCanonicalStrings(left.ontologyId, right.ontologyId) ||
        compareCanonicalStrings(left.version, right.version) || Number(right.required) - Number(left.required)
    );
    for (const dependency of dependencies.reverse()) visits.push({
      requirement: { ontologyId: dependency.ontologyId, version: dependency.version },
      requiredBy: identity, required: dependency.required,
    });
  }
  if (!resolved && !resolutionBoundExceeded) {
    const byNamespace = new Map<string, string>();
    for (const manifest of ordered) {
      const existing = byNamespace.get(manifest.ontologyId);
      if (existing && existing !== manifest.ontologyVersion) {
        addDiagnostic(diagnostics,{level:"error",code:"incompatible_dependency_constraints",ontologyId:manifest.ontologyId,
          message:`No single pack version satisfies required constraints for ${manifest.ontologyId}.`});
      }
      byNamespace.set(manifest.ontologyId,manifest.ontologyVersion);
    }
  }

  const rootIdentities = new Set(
    roots
      .map(chooseManifest)
      .filter((manifest): manifest is OntologyPackManifest => Boolean(manifest))
      .map(manifestIdentity)
  );
  const contextRequirements = validateContextRequirements(
    ordered,
    input.contextValues ?? {},
    diagnostics
  );
  const definitions = buildDefinitions(ordered, rootIdentities, diagnostics);
  const packs = ordered.map((manifest, dependencyOrder) => ({
    ontologyId: manifest.ontologyId,
    ontologyVersion: manifest.ontologyVersion,
    manifestVersion: manifest.manifestVersion,
    label: manifest.label,
    packKind: manifest.packKind,
    status: manifest.status,
    isRoot: rootIdentities.has(manifestIdentity(manifest)),
    dependencyOrder,
    contentHash: semanticHash(manifest),
  }));

  for (const pack of packs) {
    if (pack.status === "deprecated") {
      addDiagnostic(diagnostics, {
        level: "warning",
        code: "deprecated_pack",
        ontologyId: pack.ontologyId,
        message: `${pack.ontologyId}@${pack.ontologyVersion} is deprecated.`,
      });
    }
  }

  const resolutionPayload = {
    ...(mode === "deployment" ? { mode } : {}),
    roots,
    packs: packs.map(({ ontologyId, ontologyVersion, contentHash }) => ({
      ontologyId,
      ontologyVersion,
      contentHash,
    })),
    definitions: definitions.map(({ definitionKey, contentHash }) => ({
      definitionKey,
      contentHash,
    })),
    contextValues: input.contextValues ?? {},
  };

  return {
    status: diagnostics.some((item) => item.level === "error")
      ? "invalid"
      : "valid",
    mode,
    resolutionHash: semanticHash(resolutionPayload),
    roots,
    packs,
    definitions,
    contextRequirements,
    diagnostics,
  };
}
