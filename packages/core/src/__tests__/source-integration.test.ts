import { describe, expect, it } from "vitest";

import { compareCanonicalStrings, semanticHash } from "../compiler.js";
import type { JsonValue } from "../types.js";
import type { OntologyPackSourceMapping } from "../manifest.js";
import {
  canonicalSourceMappingHash,
  type CanonicalAuthorityPolicy,
  executeSourceMapping,
  type ExecuteSourceMappingResult,
  type FederatedSourceEnvelope,
  reconcileCanonicalRecords,
  resolveEntityCandidates,
} from "../source-integration.js";

const sourceMapping: OntologyPackSourceMapping = {
  id: "benefits:claimant_api_v1",
  mappingVersion: "1.0.0",
  sourceType: "api",
  sourceLocator: "synthetic://claimant-api",
  sourceSchemaVersion: "1.0.0",
  fields: "",
  sheet: "",
  range: "",
  headers: "",
  object: "benefits:person",
  properties: "",
  transform: "",
  fieldMappings: [
    {
      sourcePath: "$.fullName",
      targetProperty: "benefits:person.display_name",
      required: true,
      normalizations: ["collapse_whitespace"],
      valueMap: {},
      authorityDomain: "claimant_identity",
      conflictPolicy: "require_review",
    },
    {
      sourcePath: "$.externalId",
      targetProperty: "benefits:person.external_id",
      required: true,
      normalizations: ["trim", "uppercase"],
      valueMap: {},
      authorityDomain: "claimant_identity",
      conflictPolicy: "preserve_all",
    },
    {
      sourcePath: "$.caseStatus",
      targetProperty: "benefits:person.case_status",
      required: true,
      normalizations: ["uppercase"],
      valueMap: { ALLEGED: "alleged" },
      authorityDomain: "case_status",
      conflictPolicy: "preserve_all",
    },
    {
      sourcePath: "$.eligibilityDate",
      targetProperty: "benefits:person.eligibility_date",
      required: false,
      normalizations: ["iso_date"],
      valueMap: {},
      authorityDomain: "eligibility",
      conflictPolicy: "prefer_authority",
    },
  ],
  targetIdentity: ["benefits:person.external_id"],
  idempotencyPath: "$.messageId",
  eventTimePath: "$.eventTime",
  observedTimePath: "$.observedTime",
  authority: "claimant_channel",
  riskTier: "restricted",
  reviewStatus: "accepted",
  driftPolicy: "quarantine",
  lateArrivalPolicy: "quarantine",
  humanCheckpoint: "on_issue",
  replayable: true,
};

const sourcePayload = {
  messageId: "message-001",
  eventTime: "2026-08-29T10:00:00-07:00",
  observedTime: "2026-08-29T10:00:05-07:00",
  externalId: " ab-123 ",
  fullName: "  Ada   Lovelace  ",
  caseStatus: "alleged",
  eligibilityDate: "2026-08-29T00:00:00-07:00",
};

function envelope(
  payload: FederatedSourceEnvelope["payload"] = sourcePayload,
  overrides: Partial<FederatedSourceEnvelope> = {}
): FederatedSourceEnvelope {
  return {
    sourceSystem: "claimant-api",
    sourceLocator: "claimant-api/messages/message-001",
    sourceRecordKey: "message-001",
    sourceSchemaVersion: "1.0.0",
    payload,
    eventTime: "2026-08-29T17:00:00.000Z",
    observedTime: "2026-08-29T17:00:05.000Z",
    authenticationState: "authenticated",
    authorityRef: "authority:claimant",
    dataClassification: "restricted_pii",
    purposeTags: ["case_review", "benefit_adjudication"],
    retentionPolicy: { schedule: "synthetic-seven-year" },
    contentHash: semanticHash(payload),
    ...overrides,
  };
}

const reconciliationAuthorityPolicy: CanonicalAuthorityPolicy = {
  policyId: "benefits:canonical-authority",
  policyVersion: "1.0.0",
  prioritiesByDomain: {
    claimant_identity: ["authority:master", "authority:secondary"],
    eligibility: ["authority:claimant"],
  },
};

function reconciliationResult(input: {
  recordKey: string;
  authorityRef: string;
  displayName: string;
  conflictPolicy: "preserve_all" | "prefer_authority" | "require_review";
  externalId?: string;
  objectRef?: string;
  driftPolicy?: "reject" | "quarantine" | "allow_with_review";
  sourceSchemaVersion?: string;
  extraPayload?: Record<string, string>;
  acceptedResult?: ExecuteSourceMappingResult;
  authorityDomain?: string;
  humanCheckpoint?: "always" | "on_issue" | "none";
  reviewStatus?: string;
}): ExecuteSourceMappingResult {
  const identityField = sourceMapping.fieldMappings!.find(
    (field) => field.targetProperty === "benefits:person.external_id"
  )!;
  const nameField = sourceMapping.fieldMappings!.find(
    (field) => field.targetProperty === "benefits:person.display_name"
  )!;
  const mapping: OntologyPackSourceMapping = {
    ...structuredClone(sourceMapping),
    object: input.objectRef ?? sourceMapping.object,
    driftPolicy: input.driftPolicy ?? sourceMapping.driftPolicy,
    humanCheckpoint: input.humanCheckpoint ?? sourceMapping.humanCheckpoint,
    reviewStatus: input.reviewStatus ?? sourceMapping.reviewStatus,
    fieldMappings: [
      structuredClone(identityField),
      {
        ...structuredClone(nameField),
        authorityDomain: input.authorityDomain ?? nameField.authorityDomain,
        conflictPolicy: input.conflictPolicy,
      },
    ],
    targetIdentity: ["benefits:person.external_id"],
  };
  const payload = {
    messageId: input.recordKey,
    eventTime: "2026-08-29T10:00:00-07:00",
    observedTime: "2026-08-29T10:00:05-07:00",
    externalId: input.externalId ?? "AB-123",
    fullName: input.displayName,
    ...input.extraPayload,
  };
  return executeSourceMapping({
    mapping,
    envelope: envelope(payload, {
      sourceSystem: `source:${input.recordKey}`,
      sourceLocator: `source:${input.recordKey}/record`,
      sourceRecordKey: input.recordKey,
      sourceSchemaVersion: input.sourceSchemaVersion ?? "1.0.0",
      authorityRef: input.authorityRef,
    }),
    acceptedIdempotencyRecords: input.acceptedResult
      ? [
          {
            idempotencyKey: input.acceptedResult.receipt.idempotencyKey,
            sourcePayloadHash: input.acceptedResult.receipt.sourcePayloadHash,
            canonicalOutputHash:
              input.acceptedResult.receipt.canonicalOutputHash,
          },
        ]
      : undefined,
  });
}

function rehashReconciliationResult(result: ExecuteSourceMappingResult) {
  result.receipt.canonicalOutputHash = semanticHash(result.canonicalRecord);
  const { receiptHash: _receiptHash, ...receiptWithoutHash } = result.receipt;
  result.receipt.receiptHash = semanticHash(receiptWithoutHash);
  return result;
}

describe("source integration", () => {
  it("rejects prototype-backed source mappings without using inherited getters", () => {
    class PrototypeMapping implements OntologyPackSourceMapping {
      get id() { return "benefits:prototype-a"; }
      get mappingVersion() { return sourceMapping.mappingVersion; }
      get sourceType() { return sourceMapping.sourceType; }
      get sourceLocator() { return sourceMapping.sourceLocator; }
      get sourceSchemaVersion() { return sourceMapping.sourceSchemaVersion; }
      get fields() { return sourceMapping.fields; }
      get sheet() { return sourceMapping.sheet; }
      get range() { return sourceMapping.range; }
      get headers() { return sourceMapping.headers; }
      get object() { return sourceMapping.object; }
      get properties() { return sourceMapping.properties; }
      get transform() { return sourceMapping.transform; }
      get fieldMappings() { return sourceMapping.fieldMappings; }
      get targetIdentity() { return sourceMapping.targetIdentity; }
      get idempotencyPath() { return sourceMapping.idempotencyPath; }
      get eventTimePath() { return sourceMapping.eventTimePath; }
      get observedTimePath() { return sourceMapping.observedTimePath; }
      get authority() { return sourceMapping.authority; }
      get riskTier() { return sourceMapping.riskTier; }
      get reviewStatus() { return sourceMapping.reviewStatus; }
      get driftPolicy() { return sourceMapping.driftPolicy; }
      get lateArrivalPolicy() { return sourceMapping.lateArrivalPolicy; }
      get humanCheckpoint() { return sourceMapping.humanCheckpoint; }
      get replayable() { return sourceMapping.replayable; }
    }
    class OtherPrototypeMapping extends PrototypeMapping {
      override get id() { return "benefits:prototype-b"; }
      override get sourceLocator() { return "synthetic://prototype-b"; }
      override get object() { return "benefits:other-person"; }
    }

    const first = executeSourceMapping({
      mapping: new PrototypeMapping(),
      envelope: envelope(),
    });
    const second = executeSourceMapping({
      mapping: new OtherPrototypeMapping(),
      envelope: envelope(),
    });

    expect(first.receipt).toMatchObject({
      status: "rejected",
      mappingId: "",
      humanReviewRequired: true,
    });
    expect(second.receipt).toMatchObject({
      status: "rejected",
      mappingId: "",
      humanReviewRequired: true,
    });
    expect(second.canonicalRecord.objectRef).toBe("");
    expect(first.receipt.mappingHash).toBe(second.receipt.mappingHash);
    expect(first.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid_source_mapping_metadata" }),
      ])
    );
  });

  it("fails closed instead of throwing for a schema-valid descriptive mapping", () => {
    const descriptiveMapping: OntologyPackSourceMapping = {
      id: "benefits:legacy_csv_description",
      sourceType: "csv",
      sourceLocator: "synthetic://legacy-description",
      fields: "A:C",
      sheet: "",
      range: "",
      headers: "person_id,name,status",
      object: "benefits:person",
      properties: "external_id,display_name,case_status",
      transform: "legacy documentation only",
      authority: "legacy_owner",
      riskTier: "restricted",
      reviewStatus: "accepted",
    };

    const result = executeSourceMapping({
      mapping: descriptiveMapping,
      envelope: envelope(),
    });

    expect(result.receipt).toMatchObject({
      status: "rejected",
      humanReviewRequired: true,
      mappingId: "benefits:legacy_csv_description",
      mappingVersion: "",
      driftPolicy: "reject",
      lateArrivalPolicy: "reject",
    });
    expect(result.canonicalRecord).toEqual({
      objectRef: "benefits:person",
      identity: {},
      fields: [],
    });
    expect(result.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "source_mapping_not_executable",
          severity: "error",
        }),
        expect.objectContaining({
          code: "missing_target_identity_contract",
          severity: "error",
        }),
      ])
    );
  });

  it("maps deterministically with field-level provenance and verifiable hashes", () => {
    const sourceEnvelope = envelope();
    const originalInput = structuredClone({
      mapping: sourceMapping,
      envelope: sourceEnvelope,
    });

    const first = executeSourceMapping({
      mapping: sourceMapping,
      envelope: sourceEnvelope,
    });
    const reorderedMapping: OntologyPackSourceMapping = {
      ...structuredClone(sourceMapping),
      fieldMappings: [...sourceMapping.fieldMappings!].reverse(),
      targetIdentity: [...sourceMapping.targetIdentity!].reverse(),
    };
    const second = executeSourceMapping({
      mapping: reorderedMapping,
      envelope: structuredClone(sourceEnvelope),
    });

    expect(first).toEqual(second);
    expect({ mapping: sourceMapping, envelope: sourceEnvelope }).toEqual(
      originalInput
    );
    expect(first.receipt).toMatchObject({
      status: "mapped",
      mappingHash: canonicalSourceMappingHash(sourceMapping),
      sourcePayloadHash: semanticHash(sourcePayload),
      lateArrival: false,
      duplicate: false,
      humanReviewRequired: false,
      issues: [],
    });
    expect(first.receipt.canonicalOutputHash).toBe(
      semanticHash(first.canonicalRecord)
    );

    const values = Object.fromEntries(
      first.canonicalRecord.fields.map((field) => [field.propertyRef, field.value])
    );
    expect(values).toEqual({
      "benefits:person.case_status": "alleged",
      "benefits:person.display_name": "Ada Lovelace",
      "benefits:person.eligibility_date": "2026-08-29T07:00:00.000Z",
      "benefits:person.external_id": "AB-123",
    });
    expect(first.canonicalRecord.identity).toEqual({
      "benefits:person.external_id": "AB-123",
    });

    const identityField = first.canonicalRecord.fields.find(
      (field) => field.propertyRef === "benefits:person.external_id"
    );
    expect(identityField?.provenance).toMatchObject({
      sourceSystem: "claimant-api",
      sourceLocator: "claimant-api/messages/message-001",
      sourceRecordKey: "message-001",
      sourceSchemaVersion: "1.0.0",
      sourcePath: "$.externalId",
      sourceValueHash: semanticHash(" ab-123 "),
      sourcePayloadHash: semanticHash(sourcePayload),
      mappingId: sourceMapping.id,
      mappingHash: canonicalSourceMappingHash(sourceMapping),
      eventTime: "2026-08-29T10:00:00-07:00",
      observedTime: "2026-08-29T10:00:05-07:00",
      authenticationState: "authenticated",
      authorityRef: "authority:claimant",
      authorityDomain: "claimant_identity",
      dataClassification: "restricted_pii",
      purposeTags: ["benefit_adjudication", "case_review"],
      retentionPolicy: { schedule: "synthetic-seven-year" },
    });

    const { receiptHash, ...receiptWithoutHash } = first.receipt;
    expect(receiptHash).toBe(semanticHash(receiptWithoutHash));
  });

  it("binds executable mappings to source identity, authority, and a pinned hash", () => {
    const boundMapping: OntologyPackSourceMapping = {
      ...structuredClone(sourceMapping),
      sourceLocator: "claimant-api/messages",
      sourceSystem: "claimant-api",
      sourceLocatorMatch: "prefix",
      acceptedAuthorityRefs: ["authority:claimant", "authority:backup"],
    };
    const expectedMappingHash = canonicalSourceMappingHash(boundMapping);
    expect(
      canonicalSourceMappingHash({
        ...boundMapping,
        acceptedAuthorityRefs: [
          " authority:backup ",
          "authority:claimant",
        ],
      })
    ).toBe(expectedMappingHash);
    const accepted = executeSourceMapping({
      mapping: boundMapping,
      envelope: envelope(),
      expectedMappingHash,
    });

    expect(accepted.receipt).toMatchObject({
      status: "mapped",
      mappingHash: expectedMappingHash,
      issues: [],
    });

    const mismatches = [
      {
        envelope: envelope(undefined, { sourceSystem: "other-api" }),
        expectedMappingHash,
        code: "source_system_mismatch",
      },
      {
        envelope: envelope(undefined, {
          sourceLocator: "synthetic://claimant-api-impersonator/messages/1",
        }),
        expectedMappingHash,
        code: "source_locator_mismatch",
      },
      {
        envelope: envelope(undefined, { authorityRef: "authority:other" }),
        expectedMappingHash,
        code: "source_authority_mismatch",
      },
      {
        envelope: envelope(),
        expectedMappingHash: "0".repeat(64),
        code: "mapping_hash_mismatch",
      },
    ];
    for (const mismatch of mismatches) {
      const result = executeSourceMapping({
        mapping: boundMapping,
        envelope: mismatch.envelope,
        expectedMappingHash: mismatch.expectedMappingHash,
      });
      expect(result.receipt.status).toBe("rejected");
      expect(result.receipt.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: mismatch.code })])
      );
    }
  });

  it("fails closed on malformed runtime source selectors", () => {
    for (const malformed of [
      { acceptedAuthorityRefs: "authority:claimant" },
      {
        acceptedAuthorityRefs: [
          "authority:claimant",
          " authority:claimant ",
        ],
      },
      { sourceLocatorMatch: "prefix", sourceLocator: 42 },
      { sourceSystem: " " },
    ]) {
      const result = executeSourceMapping({
        mapping: {
          ...structuredClone(sourceMapping),
          ...malformed,
        } as unknown as OntologyPackSourceMapping,
        envelope: envelope(),
      });
      expect(result.receipt.status).toBe("rejected");
      expect(result.receipt.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "invalid_source_binding" }),
        ])
      );
    }
  });

  it("quarantines drift and late arrivals, then recognizes an idempotent replay", () => {
    const driftedPayload = {
      ...sourcePayload,
      eventTime: "2026-08-28T10:00:00-07:00",
      unexpectedField: "schema-drift",
    };
    const driftedEnvelope = envelope(driftedPayload, {
      sourceSchemaVersion: "2.0.0",
    });
    const first = executeSourceMapping({
      mapping: sourceMapping,
      envelope: driftedEnvelope,
      latestAcceptedEventTime: "2026-08-29T00:00:00.000Z",
    });

    expect(first.receipt.status).toBe("quarantined");
    expect(first.receipt.lateArrival).toBe(true);
    expect(first.receipt.duplicate).toBe(false);
    expect(first.receipt.humanReviewRequired).toBe(true);
    expect(first.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "late_arrival",
          severity: "review",
        }),
        expect.objectContaining({
          code: "source_schema_version_mismatch",
          severity: "review",
        }),
        expect.objectContaining({
          code: "unmapped_source_fields",
          severity: "review",
        }),
      ])
    );

    const replay = executeSourceMapping({
      mapping: sourceMapping,
      envelope: driftedEnvelope,
      latestAcceptedEventTime: "2026-08-29T00:00:00.000Z",
      acceptedIdempotencyRecords: [
        {
          idempotencyKey: first.receipt.idempotencyKey,
          sourcePayloadHash: first.receipt.sourcePayloadHash,
          canonicalOutputHash: first.receipt.canonicalOutputHash,
        },
      ],
    });

    expect(replay.receipt).toMatchObject({
      status: "quarantined",
      duplicate: true,
      idempotencyKey: first.receipt.idempotencyKey,
      canonicalOutputHash: first.receipt.canonicalOutputHash,
    });
    expect(replay.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "exact_duplicate_source_record",
          severity: "warning",
        }),
      ])
    );

    const clean = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope(),
    });
    const cleanReplay = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope(),
      acceptedIdempotencyRecords: [
        {
          idempotencyKey: clean.receipt.idempotencyKey,
          sourcePayloadHash: clean.receipt.sourcePayloadHash,
          canonicalOutputHash: clean.receipt.canonicalOutputHash,
        },
      ],
    });
    expect(cleanReplay.receipt).toMatchObject({
      status: "duplicate",
      duplicate: true,
      idempotencyKey: clean.receipt.idempotencyKey,
      canonicalOutputHash: clean.receipt.canonicalOutputHash,
    });
  });

  it("treats source event and observed time as immutable replay evidence, not delivery time", () => {
    const first = executeSourceMapping({ mapping: sourceMapping, envelope: envelope() });
    const acceptedIdempotencyRecords = [{
      idempotencyKey: first.receipt.idempotencyKey,
      sourcePayloadHash: first.receipt.sourcePayloadHash,
      canonicalOutputHash: first.receipt.canonicalOutputHash,
    }];
    // The mapping selects original source observation from the payload. A
    // changed non-selected transport envelope time adds no new evidence.
    const transportRetry = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope(sourcePayload, { observedTime: "2026-08-30T17:00:00.000Z" }),
      acceptedIdempotencyRecords,
    });
    expect(transportRetry.receipt).toMatchObject({
      status: "duplicate", observedTime: first.receipt.observedTime,
      canonicalOutputHash: first.receipt.canonicalOutputHash,
    });
    for (const field of ["eventTime", "observedTime"] as const) {
      const changed = executeSourceMapping({ mapping: sourceMapping,
        envelope: envelope({ ...sourcePayload, [field]: "2026-08-30T17:00:00.000Z" }),
        acceptedIdempotencyRecords });
      expect(changed.receipt).toMatchObject({
        status: "rejected", idempotencyKey: first.receipt.idempotencyKey,
      });
      expect(changed.receipt.issues).toContainEqual(expect.objectContaining({
        code: "conflicting_idempotency_key_reuse", severity: "error",
      }));
    }
    // If the mapping has no observed-time path, the envelope observation IS
    // immutable canonical provenance, not a transport attempt timestamp.
    const { observedTimePath: _ignored, ...envelopeTimeMapping } = sourceMapping;
    const { observedTime: _payloadObserved, ...payload } = sourcePayload;
    const envelopeFirst = executeSourceMapping({ mapping: envelopeTimeMapping, envelope: envelope(payload) });
    const envelopeReplay = executeSourceMapping({ mapping: envelopeTimeMapping,
      envelope: envelope(payload, { observedTime: "2026-08-30T17:00:00.000Z" }),
      acceptedIdempotencyRecords: [{
        idempotencyKey: envelopeFirst.receipt.idempotencyKey, sourcePayloadHash: envelopeFirst.receipt.sourcePayloadHash,
        canonicalOutputHash: envelopeFirst.receipt.canonicalOutputHash,
      }] });
    expect(envelopeReplay.receipt.sourcePayloadHash).toBe(envelopeFirst.receipt.sourcePayloadHash);
    expect(envelopeReplay.receipt.canonicalOutputHash).not.toBe(envelopeFirst.receipt.canonicalOutputHash);
    expect(envelopeReplay.receipt.status).toBe("rejected");
    const newObservation = executeSourceMapping({
      mapping: sourceMapping, envelope: envelope({ ...sourcePayload, messageId: "message-002", observedTime: "2026-08-30T17:00:00.000Z" },
        { sourceRecordKey: "message-002", sourceLocator: "claimant-api/messages/message-002" }),
      acceptedIdempotencyRecords,
    });
    expect(newObservation.receipt.status).toBe("mapped");
    expect(newObservation.receipt.idempotencyKey).not.toBe(first.receipt.idempotencyKey);
  });

  it("rejects explicit null required fields while preserving predicates with false or zero values", () => {
    for (const field of ["fullName", "caseStatus", "externalId"] as const) {
      const result = executeSourceMapping({ mapping: sourceMapping, envelope: envelope({ ...sourcePayload, [field]: null }) });
      expect(result.receipt).toMatchObject({ status: "rejected", humanReviewRequired: true });
      expect(result.receipt.issues).toContainEqual(expect.objectContaining({
        code: "missing_required_source_field", sourcePath: "$."+field, severity: "error",
      }));
      expect(result.canonicalRecord.fields.some(item => item.provenance.sourcePath === "$."+field)).toBe(false);
    }
    const exerciseField = (value: JsonValue) => executeSourceMapping({
      mapping: sourceMapping, envelope: envelope({ ...sourcePayload, caseStatus: value }),
    });
    for (const value of [false, 0]) {
      const result = exerciseField(value);
      expect(result.receipt.status).toBe("mapped");
      expect(result.canonicalRecord.fields.find(field => field.provenance.sourcePath === "$.caseStatus")?.value).toBe(value);
    }
    const optionalMapping = { ...sourceMapping, fieldMappings: sourceMapping.fieldMappings!.map(field =>
      field.sourcePath === "$.caseStatus" ? { ...field, required: false } : field) };
    const optional = executeSourceMapping({ mapping: optionalMapping, envelope: envelope({ ...sourcePayload, caseStatus: null }) });
    expect(optional.receipt.status).toBe("mapped");
    expect(optional.canonicalRecord.fields.find(field => field.provenance.sourcePath === "$.caseStatus")?.value).toBeNull();
    const mappedToNull = executeSourceMapping({ mapping: { ...sourceMapping,
      fieldMappings: sourceMapping.fieldMappings!.map(field => field.sourcePath === "$.caseStatus"
        ? { ...field, valueMap: { ALLEGED: null } } : field) }, envelope: envelope() });
    expect(mappedToNull.receipt).toMatchObject({ status: "rejected", humanReviewRequired: true });
    expect(mappedToNull.receipt.issues).toContainEqual(expect.objectContaining({
      code: "null_required_canonical_field", sourcePath: "$.caseStatus", severity: "error",
    }));
    expect(mappedToNull.canonicalRecord.fields.some(field => field.provenance.sourcePath === "$.caseStatus")).toBe(false);
  });

  it("rejects a normalized-ambiguous prefix locator and unsafe number identities, and reports bounded inputs", () => {
    const mapping={...sourceMapping,sourceLocator:"claimant-api/messages",sourceLocatorMatch:"prefix" as const};
    for(const locator of ["claimant-api/messages/../outside","claimant-api/messages/%2e%2e/outside","claimant-api/messages/%252e%252e","claimant-api/messages/..\\outside"]) {
      const r=executeSourceMapping({mapping,envelope:envelope(sourcePayload,{sourceLocator:locator})});
      expect(r.receipt.status).toBe("rejected");
      expect(r.receipt.issues).toContainEqual(expect.objectContaining({code:"source_locator_mismatch"}));
    }
    const badIdentity=executeSourceMapping({mapping:sourceMapping,envelope:envelope({...sourcePayload,externalId:Number.MAX_SAFE_INTEGER+1})});
    expect(badIdentity.receipt.status).toBe("rejected");
    const badKey=executeSourceMapping({mapping:sourceMapping,envelope:envelope({...sourcePayload,messageId:Number.MAX_SAFE_INTEGER+1})});
    expect(badKey.receipt.status).toBe("rejected");
    let nested:JsonValue = true; for(let i=0;i<70;i++) nested={child:nested};
    const bounded=executeSourceMapping({mapping:sourceMapping,envelope:envelope({...sourcePayload,fullName:nested})});
    expect(bounded.receipt.status).toBe("rejected");
  });
  it("reports punctuation-bearing keys as drift unless an explicitly mapped parent covers them", () => {
    const payload={...sourcePayload,profile:{"given.name":"Ada","display name":"Ada"}};
    const drift=executeSourceMapping({mapping:{...sourceMapping,driftPolicy:"reject"},envelope:envelope(payload)});
    expect(drift.receipt.status).toBe("rejected");
    const mapped=executeSourceMapping({mapping:{...sourceMapping,driftPolicy:"reject",fieldMappings:[
      ...sourceMapping.fieldMappings!,{sourcePath:"$.profile",targetProperty:"profile",required:true,normalizations:[],valueMap:{},
        authorityDomain:"profile",conflictPolicy:"preserve_all"}]},envelope:envelope(payload)});
    expect(mapped.receipt.status).toBe("mapped");
  });
  it("opts into versioned closed enums and strict datatypes without changing partial legacy behavior", () => {
    const legacy = executeSourceMapping({mapping:sourceMapping,envelope:envelope({...sourcePayload,caseStatus:"UNRECOGNIZED"})});
    expect(legacy.receipt.status).toBe("mapped");
    expect(legacy.canonicalRecord.fields.find(f=>f.provenance.sourcePath==="$.caseStatus")?.value).toBe("UNRECOGNIZED");
    const mapping:OntologyPackSourceMapping={...sourceMapping,fieldMappings:sourceMapping.fieldMappings!.map(field =>
      field.sourcePath === "$.caseStatus" ? {...field,validation:{profile:"t2k.source-field-validation.v1",enumMode:"closed",
        sourceDatatype:"string",targetDatatype:"string"}} :
      field.sourcePath === "$.fullName" ? {...field,validation:{profile:"t2k.source-field-validation.v1",enumMode:"partial",targetDatatype:"string"}} : field)};
    expect(canonicalSourceMappingHash(mapping)).not.toBe(canonicalSourceMappingHash(sourceMapping));
    const known=executeSourceMapping({mapping,envelope:envelope()});
    expect(known.receipt.status).toBe("mapped");
    expect(known.canonicalRecord.fields.find(f=>f.provenance.sourcePath==="$.caseStatus")?.value).toBe("alleged");
    for (const [payload,code,path] of [
      [{...sourcePayload,caseStatus:"UNRECOGNIZED"},"source_field_unknown_enum_code","$.caseStatus"],
      [{...sourcePayload,caseStatus:123},"source_field_datatype_mismatch","$.caseStatus"],
      [{...sourcePayload,fullName:{display:"Ada"}},"target_field_datatype_mismatch","$.fullName"],
    ] as const) {
      const rejected=executeSourceMapping({mapping,envelope:envelope(payload)});
      expect(rejected.receipt).toMatchObject({status:"quarantined",humanReviewRequired:true});
      expect(rejected.receipt.issues).toContainEqual(expect.objectContaining({code,sourcePath:path,severity:"review"}));
      expect(rejected.canonicalRecord.fields.some(f=>f.provenance.sourcePath===path)).toBe(false);
    }
    // A changed/stripped validation policy must not retain the reviewed hash.
    expect(executeSourceMapping({mapping:sourceMapping,envelope:envelope(),expectedMappingHash:canonicalSourceMappingHash(mapping)}).receipt.status).toBe("rejected");
    const malformed:OntologyPackSourceMapping={...mapping,fieldMappings:mapping.fieldMappings!.map(f=>f.sourcePath==="$.caseStatus"?
      {...f,valueMap:{ALLEGED:42}}:f)};
    expect(executeSourceMapping({mapping:malformed,envelope:envelope()}).receipt.issues).toContainEqual(expect.objectContaining({code:"invalid_source_field_validation",severity:"error"}));
    const optionalNullable:OntologyPackSourceMapping={...sourceMapping,fieldMappings:sourceMapping.fieldMappings!.map(f=>f.sourcePath==="$.eligibilityDate"?
      {...f,validation:{profile:"t2k.source-field-validation.v1",enumMode:"partial",targetDatatype:"timestamp",allowNull:true}}:f)};
    const nullReceipt=executeSourceMapping({mapping:optionalNullable,envelope:envelope({...sourcePayload,eligibilityDate:null})});
    expect(nullReceipt.receipt.status).toBe("mapped");
    expect(nullReceipt.canonicalRecord.fields.find(f=>f.provenance.sourcePath==="$.eligibilityDate")?.value).toBeNull();
  });
  it("rejects changed content that reuses an accepted idempotency key", () => {
    const first = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope(),
    });
    const changedPayload = { ...sourcePayload, fullName: "Grace Hopper" };
    const conflict = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope(changedPayload),
      acceptedIdempotencyRecords: [
        {
          idempotencyKey: first.receipt.idempotencyKey,
          sourcePayloadHash: first.receipt.sourcePayloadHash,
          canonicalOutputHash: first.receipt.canonicalOutputHash,
        },
      ],
    });

    expect(conflict.receipt).toMatchObject({
      status: "rejected",
      duplicate: true,
      idempotencyKey: first.receipt.idempotencyKey,
    });
    expect(conflict.receipt.sourcePayloadHash).not.toBe(
      first.receipt.sourcePayloadHash
    );
    expect(conflict.receipt.canonicalOutputHash).not.toBe(
      first.receipt.canonicalOutputHash
    );
    expect(conflict.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "conflicting_idempotency_key_reuse",
          severity: "error",
        }),
      ])
    );
  });

  it("quarantines a reused key when prior hashes are unavailable", () => {
    const first = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope(),
    });
    const unverified = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope(),
      seenIdempotencyKeys: [first.receipt.idempotencyKey],
    });

    expect(unverified.receipt).toMatchObject({
      status: "quarantined",
      duplicate: true,
      humanReviewRequired: true,
    });
    expect(unverified.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "unverified_idempotency_key_reuse",
          severity: "review",
        }),
      ])
    );
  });

  it("rejects source drift and late arrivals when the mapping fails closed", () => {
    const rejectingMapping: OntologyPackSourceMapping = {
      ...sourceMapping,
      driftPolicy: "reject",
      lateArrivalPolicy: "reject",
    };
    const rejected = executeSourceMapping({
      mapping: rejectingMapping,
      envelope: envelope(
        {
          ...sourcePayload,
          eventTime: "2026-08-28T10:00:00-07:00",
          unexpectedField: "schema-drift",
        },
        { sourceSchemaVersion: "2.0.0" }
      ),
      latestAcceptedEventTime: "2026-08-29T00:00:00.000Z",
    });

    expect(rejected.receipt.status).toBe("rejected");
    expect(rejected.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "late_arrival",
          severity: "error",
        }),
        expect.objectContaining({
          code: "source_schema_version_mismatch",
          severity: "error",
        }),
        expect.objectContaining({
          code: "unmapped_source_fields",
          severity: "error",
        }),
      ])
    );
  });

  it("preserves review obligations for accept-with-review policies", () => {
    const reviewMapping: OntologyPackSourceMapping = {
      ...sourceMapping,
      driftPolicy: "allow_with_review",
      lateArrivalPolicy: "accept_with_review",
      humanCheckpoint: "none",
    };
    const payload = {
      ...sourcePayload,
      eventTime: "2026-08-28T10:00:00-07:00",
      newOptionalField: "schema-drift",
    };
    const result = executeSourceMapping({
      mapping: reviewMapping,
      envelope: envelope(payload),
      latestAcceptedEventTime: "2026-08-29T00:00:00.000Z",
    });

    expect(result.receipt).toMatchObject({
      status: "mapped",
      lateArrival: true,
      humanReviewRequired: true,
    });
    expect(result.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "late_arrival", severity: "warning" }),
        expect.objectContaining({
          code: "unmapped_source_fields",
          severity: "warning",
        }),
      ])
    );
  });

  it("maps an allowed source-schema mismatch but preserves required review", () => {
    const result = executeSourceMapping({
      mapping: { ...sourceMapping, driftPolicy: "allow_with_review" },
      envelope: envelope(sourcePayload, { sourceSchemaVersion: "2.0.0" }),
    });

    expect(result.receipt).toMatchObject({
      status: "mapped",
      humanReviewRequired: true,
    });
    expect(result.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "source_schema_version_mismatch",
          severity: "warning",
        }),
      ])
    );
  });

  it("rejects blank, nonfinite, or blank-fallback idempotency values", () => {
    const cases = [
      {
        mapping: sourceMapping,
        envelope: envelope({ ...sourcePayload, messageId: "   " }),
      },
      {
        mapping: sourceMapping,
        envelope: envelope({ ...sourcePayload, messageId: Number.NaN }),
      },
      {
        mapping: sourceMapping,
        envelope: envelope({ ...sourcePayload, messageId: {} }),
      },
      {
        mapping: sourceMapping,
        envelope: envelope({ ...sourcePayload, messageId: [] }),
      },
      {
        mapping: sourceMapping,
        envelope: envelope({ ...sourcePayload, messageId: { part: [] } }),
      },
      {
        mapping: {
          ...sourceMapping,
          replayable: false,
          idempotencyPath: undefined,
        },
        envelope: envelope(sourcePayload, { sourceRecordKey: "   " }),
      },
    ];

    for (const input of cases) {
      const result = executeSourceMapping(input);
      expect(result.receipt.status).toBe("rejected");
      expect(result.receipt.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "missing_idempotency_value",
            severity: "error",
          }),
        ])
      );
    }
  });

  it("rejects timezone-less source and watermark timestamps", () => {
    const timezoneLessPayload = {
      ...sourcePayload,
      eventTime: "2026-08-29T10:00:00",
      observedTime: "2026-08-29T10:00:05",
    };
    const result = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope(timezoneLessPayload),
      latestAcceptedEventTime: "2026-08-29T09:00:00",
    });

    expect(result.receipt.status).toBe("rejected");
    expect(result.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid_event_time", severity: "error" }),
        expect.objectContaining({
          code: "invalid_observed_time",
          severity: "error",
        }),
        expect.objectContaining({
          code: "invalid_latest_accepted_event_time",
          severity: "error",
        }),
      ])
    );
  });

  it("rejects a supplied blank event-time watermark", () => {
    const result = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope(),
      latestAcceptedEventTime: "",
    });

    expect(result.receipt.status).toBe("rejected");
    expect(result.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "invalid_latest_accepted_event_time",
          severity: "error",
        }),
      ])
    );
  });

  it("never truncates an event or its watermark across a late-arrival boundary", () => {
    const run = (event: string, watermark: string) => executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope({ ...sourcePayload, eventTime: "2026-08-29T17:00:00." + event + "Z" }),
      latestAcceptedEventTime: "2026-08-29T17:00:00." + watermark + "Z",
    }).receipt;
    expect(run("000100", "000900")).toMatchObject({
      status: "rejected", issues: expect.arrayContaining([
        expect.objectContaining({ code: "invalid_event_time" }),
        expect.objectContaining({ code: "invalid_latest_accepted_event_time" }),
      ]),
    });
    expect(run("001000", "002")).toMatchObject({ status: "quarantined", lateArrival: true });
    expect(run("002", "002000")).toMatchObject({ status: "mapped", lateArrival: false });
  });

  it("rejects calendar-overflow source timestamps", () => {
    const invalidPayload = {
      ...sourcePayload,
      eventTime: "2026-02-30T10:00:00Z",
      observedTime: "2026-08-29T24:00:00Z",
    };
    const result = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope(invalidPayload),
    });

    expect(result.receipt.status).toBe("rejected");
    expect(result.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid_event_time", severity: "error" }),
        expect.objectContaining({
          code: "invalid_observed_time",
          severity: "error",
        }),
      ])
    );
  });

  it("rejects tampered content and missing required fields without hiding them as duplicates", () => {
    const tamperedPayload = { ...sourcePayload };
    delete (tamperedPayload as Partial<typeof sourcePayload>).externalId;
    const rejected = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope(tamperedPayload, {
        contentHash: semanticHash({ ...tamperedPayload, injected: true }),
      }),
      seenIdempotencyKeys: [
        executeSourceMapping({
          mapping: sourceMapping,
          envelope: envelope(tamperedPayload),
        }).receipt.idempotencyKey,
      ],
    });

    expect(rejected.receipt).toMatchObject({
      status: "rejected",
      duplicate: true,
      humanReviewRequired: true,
    });
    expect(rejected.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "source_content_hash_mismatch",
          severity: "error",
        }),
        expect.objectContaining({
          code: "missing_required_source_field",
          severity: "error",
          targetProperty: "benefits:person.external_id",
        }),
      ])
    );
  });

  it("rejects an explicitly supplied blank content hash", () => {
    const result = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope(sourcePayload, { contentHash: "" }),
    });

    expect(result.receipt.status).toBe("rejected");
    expect(result.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "source_content_hash_mismatch",
          severity: "error",
        }),
      ])
    );
  });

  it("rejects duplicate canonical targets without selecting an identity value", () => {
    const duplicateMapping: OntologyPackSourceMapping = {
      ...structuredClone(sourceMapping),
      fieldMappings: [
        ...sourceMapping.fieldMappings!,
        {
          ...sourceMapping.fieldMappings!.find(
            (field) => field.targetProperty === "benefits:person.external_id"
          )!,
          sourcePath: "$.alternateExternalId",
        },
      ],
    };
    const payload = { ...sourcePayload, alternateExternalId: "AB-999" };
    const result = executeSourceMapping({
      mapping: duplicateMapping,
      envelope: envelope(payload),
    });

    expect(result.receipt.status).toBe("rejected");
    expect(result.canonicalRecord.identity).toEqual({});
    expect(
      result.canonicalRecord.fields.some(
        (field) => field.propertyRef === "benefits:person.external_id"
      )
    ).toBe(false);
    expect(result.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "duplicate_target_property_mapping",
          severity: "error",
        }),
        expect.objectContaining({
          code: "target_identity_not_exactly_mapped",
          severity: "error",
        }),
        expect.objectContaining({
          code: "missing_target_identity_value",
          severity: "error",
        }),
      ])
    );
  });

  it("rejects alias-mismatched identity references instead of returning empty identity", () => {
    const aliasMapping: OntologyPackSourceMapping = {
      ...structuredClone(sourceMapping),
      targetIdentity: ["external_id"],
    };
    const result = executeSourceMapping({
      mapping: aliasMapping,
      envelope: envelope(),
    });

    expect(result.receipt.status).toBe("rejected");
    expect(result.canonicalRecord.identity).toEqual({});
    expect(result.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "target_identity_not_exactly_mapped",
          severity: "error",
        }),
        expect.objectContaining({
          code: "missing_target_identity_value",
          severity: "error",
        }),
      ])
    );
  });

  it("rejects a second source path targeting an alias of an existing field", () => {
    const mapping = structuredClone(sourceMapping);
    mapping.fieldMappings!.push({
      ...mapping.fieldMappings![1], sourcePath: "$.otherId", targetProperty: "external_id",
    });
    const result = executeSourceMapping({
      mapping, envelope: envelope({ ...sourcePayload, otherId: "other" }),
    });
    expect(result.receipt.status).toBe("rejected");
    expect(result.canonicalRecord.identity).toEqual({});
    expect(result.receipt.issues.some((i) => i.code === "duplicate_target_property_mapping")).toBe(true);
  });

  it("rejects malformed and duplicate raw identity contracts", () => {
    const malformedMapping = {
      ...structuredClone(sourceMapping),
      targetIdentity: ["benefits:person.external_id", ""],
    } as OntologyPackSourceMapping;
    const duplicateMapping = {
      ...structuredClone(sourceMapping),
      targetIdentity: [
        "benefits:person.external_id",
        "benefits:person.external_id",
      ],
    } as OntologyPackSourceMapping;

    const malformed = executeSourceMapping({
      mapping: malformedMapping,
      envelope: envelope(),
    });
    const duplicate = executeSourceMapping({
      mapping: duplicateMapping,
      envelope: envelope(),
    });

    expect(malformed.receipt).toMatchObject({ status: "rejected" });
    expect(malformed.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid_target_identity_contract" }),
      ])
    );
    expect(duplicate.receipt).toMatchObject({ status: "rejected" });
    expect(duplicate.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "duplicate_target_identity_property",
        }),
      ])
    );
  });

  it("rejects schema-invalid executable identity and field definitions", () => {
    const identityField = sourceMapping.fieldMappings!.find(
      (field) => field.targetProperty === "benefits:person.external_id"
    )!;
    const displayNameField = sourceMapping.fieldMappings!.find(
      (field) => field.targetProperty === "benefits:person.display_name"
    )!;
    const mappings = [
      {
        ...structuredClone(sourceMapping),
        fieldMappings: sourceMapping.fieldMappings!.map((field) =>
          field.targetProperty === identityField.targetProperty
            ? { ...field, targetProperty: " " }
            : structuredClone(field)
        ),
        targetIdentity: [" "],
      },
      {
        ...structuredClone(sourceMapping),
        fieldMappings: sourceMapping.fieldMappings!.map((field) =>
          field.targetProperty === displayNameField.targetProperty
            ? { ...field, authorityDomain: " " }
            : structuredClone(field)
        ),
      },
      {
        ...structuredClone(sourceMapping),
        fieldMappings: sourceMapping.fieldMappings!.map((field) =>
          field.targetProperty === displayNameField.targetProperty
            ? { ...field, targetProperty: "Not A Namespaced Id" }
            : structuredClone(field)
        ),
      },
      {
        ...structuredClone(sourceMapping),
        fieldMappings: sourceMapping.fieldMappings!.map((field) =>
          field.targetProperty === displayNameField.targetProperty
            ? { ...field, normalizations: ["trim", "trim"] }
            : structuredClone(field)
        ),
      },
    ] as OntologyPackSourceMapping[];

    for (const mapping of mappings) {
      const result = executeSourceMapping({ mapping, envelope: envelope() });

      expect(result.receipt).toMatchObject({
        status: "rejected",
        humanReviewRequired: true,
      });
      expect(result.receipt.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "invalid_source_field_mapping",
            severity: "error",
          }),
        ])
      );
    }
  });

  it("rejects missing or blank executable mapping metadata", () => {
    const invalidMappings = [
      { ...structuredClone(sourceMapping), id: undefined },
      { ...structuredClone(sourceMapping), object: " " },
      { ...structuredClone(sourceMapping), sourceType: " " },
      { ...structuredClone(sourceMapping), sourceLocator: " " },
      { ...structuredClone(sourceMapping), authority: " " },
      { ...structuredClone(sourceMapping), reviewStatus: " " },
      { ...structuredClone(sourceMapping), mappingVersion: " " },
      { ...structuredClone(sourceMapping), sourceSchemaVersion: " " },
    ] as unknown as OntologyPackSourceMapping[];

    for (const mapping of invalidMappings) {
      const result = executeSourceMapping({ mapping, envelope: envelope() });

      expect(result.receipt.status).toBe("rejected");
      expect(result.receipt.humanReviewRequired).toBe(true);
      expect(
        result.receipt.issues.some((item) => item.severity === "error")
      ).toBe(true);
    }
  });

  it("rejects null and blank canonical identity values after normalization", () => {
    for (const invalidIdentity of [null, "", "   "] as const) {
      const payload = { ...sourcePayload, externalId: invalidIdentity };
      const result = executeSourceMapping({
        mapping: sourceMapping,
        envelope: envelope(payload),
      });

      expect(result.receipt.status).toBe("rejected");
      expect(result.canonicalRecord.identity).toEqual({});
      expect(result.receipt.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "invalid_target_identity_value",
            severity: "error",
            targetProperty: "benefits:person.external_id",
          }),
        ])
      );
    }
  });

  it("detects nested source drift and lets an explicit root mapping cover descendants", () => {
    const nestedMapping: OntologyPackSourceMapping = {
      ...structuredClone(sourceMapping),
      driftPolicy: "reject",
      fieldMappings: sourceMapping.fieldMappings!.map((field) =>
        field.targetProperty === "benefits:person.display_name"
          ? { ...field, sourcePath: "$.profile.fullName" }
          : field
      ),
    };
    const { fullName: _fullName, ...basePayload } = sourcePayload;
    const nestedPayload = {
      ...basePayload,
      profile: { fullName: "Ada Lovelace", unexpectedSibling: "drift" },
    };
    const nested = executeSourceMapping({
      mapping: nestedMapping,
      envelope: envelope(nestedPayload),
    });
    expect(nested.receipt.status).toBe("rejected");
    expect(nested.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "unmapped_source_fields",
          severity: "error",
          message: expect.stringContaining("$.profile.unexpectedSibling"),
        }),
      ])
    );

    const rootMapping: OntologyPackSourceMapping = {
      ...structuredClone(sourceMapping),
      driftPolicy: "reject",
      fieldMappings: sourceMapping.fieldMappings!.map((field) =>
        field.targetProperty === "benefits:person.display_name"
          ? { ...field, sourcePath: "$", normalizations: [] }
          : field
      ),
    };
    const root = executeSourceMapping({
      mapping: rootMapping,
      envelope: envelope({ ...sourcePayload, newlyAdded: { nested: true } }),
    });
    expect(root.receipt.status).toBe("mapped");
    expect(
      root.receipt.issues.some((item) => item.code === "unmapped_source_fields")
    ).toBe(false);

    const collisionMapping: OntologyPackSourceMapping = {
      ...structuredClone(nestedMapping),
      fieldMappings: nestedMapping.fieldMappings!.map((field) =>
        field.targetProperty === "benefits:person.display_name"
          ? { ...field, required: false }
          : field
      ),
    };
    const collisionPayload = {
      ...basePayload,
      "profile.fullName": "unaddressable-key-collision",
    };
    const collision = executeSourceMapping({
      mapping: collisionMapping,
      envelope: envelope(collisionPayload),
    });
    expect(collision.receipt.status).toBe("rejected");
    expect(collision.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "unmapped_source_fields",
          severity: "error",
          message: expect.stringContaining('$["profile.fullName"]'),
        }),
      ])
    );

    const rootControlMapping: OntologyPackSourceMapping = {
      ...structuredClone(sourceMapping),
      driftPolicy: "reject",
      idempotencyPath: "$",
    };
    const rootControl = executeSourceMapping({
      mapping: rootControlMapping,
      envelope: envelope({
        ...sourcePayload,
        unexpected: { secret: "must-not-be-covered-by-control-path" },
      }),
    });
    expect(rootControl.receipt.status).toBe("rejected");
    expect(rootControl.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "invalid_control_source_path",
          severity: "error",
          sourcePath: "$",
        }),
        expect.objectContaining({
          code: "unmapped_source_fields",
          severity: "error",
          message: expect.stringContaining("$.unexpected.secret"),
        }),
      ])
    );
  });

  it("rejects and normalizes an unrecognized authentication state", () => {
    const result = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope(sourcePayload, {
        authenticationState: "forged" as FederatedSourceEnvelope["authenticationState"],
      }),
    });

    expect(result.receipt).toMatchObject({
      status: "rejected",
      authenticationState: "unknown",
      humanReviewRequired: true,
    });
    expect(result.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "invalid_source_authentication_state",
          severity: "error",
        }),
      ])
    );
    expect(
      result.canonicalRecord.fields.every(
        (field) => field.provenance.authenticationState === "unknown"
      )
    ).toBe(true);

    const proposal = reconcileCanonicalRecords({
      results: [result],
      authorityPolicy: reconciliationAuthorityPolicy,
    });
    expect(proposal.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "unaccepted_source_evidence_excluded",
        }),
      ])
    );
    expect(
      proposal.issues.some((item) => item.code === "malformed_source_receipt")
    ).toBe(false);
  });

  it.each(["2026-02-30","2025-02-29","0000-01-01","0001-01-01T00:00:00+00:01","9999-12-31T23:59:59-00:01"])("rejects invalid calendar dates instead of mapping them verbatim: %s", (eligibilityDate) => {
    const result = executeSourceMapping({
      mapping: sourceMapping,
      envelope: envelope({
        ...sourcePayload,
        eligibilityDate,
      }),
    });

    expect(result.receipt.status).toBe("rejected");
    expect(
      result.canonicalRecord.fields.some(
        (field) =>
          field.propertyRef === "benefits:person.eligibility_date"
      )
    ).toBe(false);
    expect(result.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "invalid_iso_date_value",
          severity: "error",
          sourcePath: "$.eligibilityDate",
          targetProperty: "benefits:person.eligibility_date",
        }),
      ])
    );
  });

  it("fails closed deterministically on malformed source collection shapes", () => {
    const malformedEnvelope = {
      ...envelope(),
      purposeTags: null,
      retentionPolicy: null,
    } as unknown as FederatedSourceEnvelope;
    const malformedInput = {
      mapping: sourceMapping,
      envelope: malformedEnvelope,
      acceptedIdempotencyRecords: null,
      seenIdempotencyKeys: "not-an-array",
    } as unknown as Parameters<typeof executeSourceMapping>[0];

    const first = executeSourceMapping(malformedInput);
    const second = executeSourceMapping(structuredClone(malformedInput));

    expect(first).toEqual(second);
    expect(first.receipt).toMatchObject({
      status: "rejected",
      purposeTags: [],
      retentionPolicy: {},
    });
    expect(first.receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid_source_purpose_tags" }),
        expect.objectContaining({ code: "invalid_source_retention_policy" }),
        expect.objectContaining({ code: "invalid_accepted_idempotency_evidence" }),
        expect.objectContaining({ code: "invalid_seen_idempotency_keys" }),
      ])
    );

    const missing = executeSourceMapping(
      null as unknown as Parameters<typeof executeSourceMapping>[0]
    );
    expect(missing.receipt).toMatchObject({
      status: "rejected",
      authenticationState: "unknown",
      mappingId: "",
      sourceSystem: "",
    });
  });
});

describe("canonical record reconciliation", () => {
  function aliasResult(prefix: string, fullName: string, inherited = false) {
    const mapping = structuredClone(sourceMapping);
    mapping.object = "person";
    mapping.fieldMappings = mapping.fieldMappings!.map((field) => {
      const id = field.targetProperty.split(".")[1];
      return {
        ...field, targetProperty: prefix + id,
        ...(inherited ? { resolvedTargetProperty: id } : {}),
      };
    });
    mapping.targetIdentity = [prefix + "external_id"];
    const result = executeSourceMapping({
      mapping, envelope: envelope({ ...sourcePayload, fullName }),
    });
    expect(result.receipt.status).toBe("mapped");
    return result;
  }

  it.each(["person.", "benefits:person.", "benefits:parent."])(
    "routes conflicts on %s aliases to review and retains every source spelling",
    (prefix) => {
      const results = [
        aliasResult("", "A"), aliasResult(prefix, "B", prefix === "benefits:parent."),
      ];
      const input = { results, authorityPolicy: reconciliationAuthorityPolicy };
      const proposed = reconcileCanonicalRecords(input);
      expect(proposed).toEqual(reconcileCanonicalRecords({ ...input, results: [...results].reverse() }));
      expect(proposed).toMatchObject({
        status: "needs_review", humanReviewRequired: true, identity: { external_id: "AB-123" },
      });
      expect(proposed.fields).toHaveLength(4);
      const name = field(proposed, "display_name");
      expect(name).toMatchObject({ status: "needs_review", selectedValue: null });
      expect(name.candidates).toHaveLength(2);
      expect(name.candidates.find((c) => c.value === "B")!.evidence[0]).toMatchObject({
        sourcePropertyRef: prefix + "display_name", provenance: { sourcePath: "$.fullName" },
      });
      expect(field(proposed, "external_id").candidates[0].evidence).toHaveLength(2);
    }
  );

  it("does not combine different qualified namespaces under an unqualified object", () => {
    const results = [aliasResult("first:person.", "A"), aliasResult("other:person.", "A")];
    const proposal = reconcileCanonicalRecords({ results, authorityPolicy: reconciliationAuthorityPolicy });
    expect(proposal.status).toBe("rejected");
    expect(proposal.issues.some((issue) => issue.code === "ambiguous_property_namespace")).toBe(true);
    expect(proposal.fields.every((f) => f.selectedValue === null)).toBe(true);
  });

  it("rejects unresolved ancestor aliases instead of accepting a second unrelated value", () => {
    const results = [aliasResult("", "A"), aliasResult("benefits:parent.", "B")];
    const proposal = reconcileCanonicalRecords({ results, authorityPolicy: reconciliationAuthorityPolicy });
    expect(proposal.status).toBe("rejected");
    expect(proposal.issues.some((issue) => issue.code === "ambiguous_property_id")).toBe(true);
    expect(proposal.fields.every((f) => f.selectedValue === null)).toBe(true);
  });

  it("requires ranked authority even for one value and does not let an explicit null win", () => {
    const unranked = reconciliationResult({recordKey:"unranked-single",authorityRef:"authority:unknown",displayName:"Ada",conflictPolicy:"prefer_authority"});
    const one = reconcileCanonicalRecords({results:[unranked],authorityPolicy:reconciliationAuthorityPolicy});
    expect(one.status).toBe("needs_review");
    expect(field(one).selectedValueHash).toBeNull();
    const mapping={...sourceMapping,fieldMappings:sourceMapping.fieldMappings!.map(f=> f.sourcePath==="$.fullName"?{...f,required:false,conflictPolicy:"prefer_authority" as const}:f)};
    const unknown=executeSourceMapping({mapping,envelope:envelope({...sourcePayload,messageId:"null-observation",fullName:null},{sourceRecordKey:"null-observation",authorityRef:"authority:master"})});
    const known=executeSourceMapping({mapping,envelope:envelope({...sourcePayload,messageId:"known-observation",fullName:"Ada"},{sourceRecordKey:"known-observation",authorityRef:"authority:secondary"})});
    const proposal=reconcileCanonicalRecords({results:[unknown,known],authorityPolicy:reconciliationAuthorityPolicy});
    expect(proposal.status).toBe("needs_review");
    expect(field(proposal).selectedValueHash).toBeNull();
    expect(field(proposal).candidates.map(c=>c.value)).toContain(null);
  });
  it("preserves distinct compiled dotted ids whose last segments coincide", () => {
    const mapping = structuredClone(sourceMapping);
    mapping.fieldMappings![0].targetProperty = "benefits:person.address.name";
    mapping.fieldMappings![0].resolvedTargetProperty = "address.name";
    mapping.fieldMappings![2].targetProperty = "benefits:person.name";
    const mapped = executeSourceMapping({ mapping, envelope: envelope() });
    const proposal = reconcileCanonicalRecords({
      results: [mapped], authorityPolicy: reconciliationAuthorityPolicy,
    });
    expect(proposal.status).toBe("proposed");
    expect(field(proposal, "benefits:person.address.name").selectedValue).toBe("Ada Lovelace");
    expect(field(proposal, "benefits:person.name").selectedValue).toBe("alleged");
  });

  it("reserves dotted local ids before preserving unrelated qualified spellings", () => {
    const results = ["benefits:person.", "parent."].map((prefix) => {
      const mapping = structuredClone(sourceMapping);
      mapping.fieldMappings![0].targetProperty = "person.name";
      mapping.fieldMappings![2].targetProperty = prefix + "person.name";
      mapping.fieldMappings![2].resolvedTargetProperty = "person.name";
      return executeSourceMapping({ mapping, envelope: envelope() });
    });
    const input = { results, authorityPolicy: reconciliationAuthorityPolicy };
    const proposal = reconcileCanonicalRecords(input);
    expect(proposal).toEqual(reconcileCanonicalRecords({ ...input, results: [...results].reverse() }));
    expect(proposal.status).toBe("proposed");
    expect(field(proposal, "name").selectedValue).toBe("Ada Lovelace");
    expect(field(proposal, "person.name").selectedValue).toBe("alleged");
  });

  it("rejects concurrently mapped conflicting evidence for the same idempotency key", () => {
    const results = ["A", "B"].map((displayName) => reconciliationResult({
      recordKey: "same-message", authorityRef: "authority:master", displayName,
      conflictPolicy: "preserve_all",
    }));
    expect(results[0].receipt.idempotencyKey).toBe(results[1].receipt.idempotencyKey);
    const input = { results, authorityPolicy: reconciliationAuthorityPolicy };
    const proposal = reconcileCanonicalRecords(input);
    expect(proposal.status).toBe("rejected");
    expect(proposal.issues.some((issue) => issue.code === "conflicting_idempotency_key_reuse")).toBe(true);
    expect(proposal.fields.every((f) => f.selectedValue === null)).toBe(true);
    expect(proposal).toEqual(reconcileCanonicalRecords({ ...input, results: [...results].reverse() }));
  });

  it("rejects prototype-backed authority policies before selection or hashing", () => {
    class PrototypeAuthorityPolicy implements CanonicalAuthorityPolicy {
      get policyId() { return "benefits:prototype-policy"; }
      get policyVersion() { return "1"; }
      get prioritiesByDomain() {
        return {
          claimant_identity: ["authority:master", "authority:secondary"],
        };
      }
    }
    class ReversePrototypeAuthorityPolicy implements CanonicalAuthorityPolicy {
      get policyId() { return "benefits:prototype-policy"; }
      get policyVersion() { return "1"; }
      get prioritiesByDomain() {
        return {
          claimant_identity: ["authority:secondary", "authority:master"],
        };
      }
    }
    const master = reconciliationResult({
      recordKey: "prototype-policy-master",
      authorityRef: "authority:master",
      displayName: "Ada Lovelace",
      conflictPolicy: "prefer_authority",
    });
    const secondary = reconciliationResult({
      recordKey: "prototype-policy-secondary",
      authorityRef: "authority:secondary",
      displayName: "A. Lovelace",
      conflictPolicy: "prefer_authority",
    });
    const proposal = reconcileCanonicalRecords({
      results: [master, secondary],
      authorityPolicy: new PrototypeAuthorityPolicy(),
    });
    const reversed = reconcileCanonicalRecords({
      results: [master, secondary],
      authorityPolicy: new ReversePrototypeAuthorityPolicy(),
    });

    for (const result of [proposal, reversed]) {
      expect(result).toMatchObject({
        status: "rejected",
        policyId: "",
        humanReviewRequired: true,
      });
      expect(
        result.fields.find(
          ({ propertyRef }) =>
            propertyRef === "benefits:person.display_name"
        )
      ).toMatchObject({ status: "needs_review", selectedValue: null });
    }
    expect(proposal.policyHash).toBe(reversed.policyHash);
    expect(proposal.includedReceiptHashes).toEqual(
      [master.receipt.receiptHash, secondary.receipt.receiptHash].sort(
        compareCanonicalStrings
      )
    );
    expect(proposal.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid_authority_policy" }),
      ])
    );
  });

  function field(
    proposal: ReturnType<typeof reconcileCanonicalRecords>,
    propertyRef = "benefits:person.display_name"
  ) {
    return proposal.fields.find(
      (candidate) => candidate.propertyRef === propertyRef
    )!;
  }

  it("coalesces equal values with all provenance deterministically without mutating inputs", () => {
    const master = reconciliationResult({
      recordKey: "master-1",
      authorityRef: "authority:master",
      displayName: " Ada   Lovelace ",
      conflictPolicy: "prefer_authority",
    });
    const secondary = reconciliationResult({
      recordKey: "secondary-1",
      authorityRef: "authority:secondary",
      displayName: "Ada Lovelace",
      conflictPolicy: "prefer_authority",
    });
    const input = {
      results: [master, secondary],
      authorityPolicy: structuredClone(reconciliationAuthorityPolicy),
    };
    const original = structuredClone(input);

    const first = reconcileCanonicalRecords(input);
    const reordered = reconcileCanonicalRecords({
      ...input,
      results: [...input.results].reverse(),
    });

    expect(first).toEqual(reordered);
    expect(input).toEqual(original);
    expect(first).toMatchObject({
      proposalVersion: "t2k.canonical-reconciliation-proposal.v1",
      status: "proposed",
      objectRef: "benefits:person",
      identity: { "benefits:person.external_id": "AB-123" },
      policyId: reconciliationAuthorityPolicy.policyId,
      policyVersion: reconciliationAuthorityPolicy.policyVersion,
      policyHash: semanticHash(reconciliationAuthorityPolicy),
      humanReviewRequired: false,
      nonMutating: true,
      alternativesPreserved: true,
      issues: [],
    });
    expect(field(first)).toMatchObject({
      status: "selected",
      resolution: "single_value",
      selectedValue: "Ada Lovelace",
    });
    expect(field(first).candidates).toHaveLength(1);
    expect(field(first).candidates[0].evidence).toHaveLength(2);
    expect(
      field(first).candidates[0].evidence.map(
        (evidence) => evidence.receiptAuthorityRef
      )
    ).toEqual(["authority:master", "authority:secondary"]);
    expect(first.inputHash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.proposalHash).toMatch(/^[a-f0-9]{64}$/);
    const { proposalHash, ...proposalWithoutHash } = first;
    expect(proposalHash).toBe(semanticHash(proposalWithoutHash));
  });

  it("rejects an invalid authority policy or an empty mapped-evidence set", () => {
    const result = reconciliationResult({
      recordKey: "invalid-policy",
      authorityRef: "authority:master",
      displayName: "Ada Lovelace",
      conflictPolicy: "prefer_authority",
    });
    const invalidPolicy = reconcileCanonicalRecords({
      results: [result],
      authorityPolicy: {
        policyId: " ",
        policyVersion: "1.0.0",
        prioritiesByDomain: {},
      },
    });
    const empty = reconcileCanonicalRecords({
      results: [],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(invalidPolicy.status).toBe("rejected");
    expect(invalidPolicy.fields.every((candidate) => candidate.selectedValue === null)).toBe(
      true
    );
    expect(invalidPolicy.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid_authority_policy" }),
      ])
    );
    expect(empty).toMatchObject({
      status: "rejected",
      objectRef: "",
      identity: {},
      fields: [],
      humanReviewRequired: true,
    });
    expect(empty.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "no_mapped_source_evidence" }),
      ])
    );
  });

  it("fails closed without throwing for malformed serialized shapes", () => {
    const valid = reconciliationResult({
      recordKey: "malformed-shape-control",
      authorityRef: "authority:master",
      displayName: "Ada Lovelace",
      conflictPolicy: "prefer_authority",
    });
    const malformedFieldRecord = structuredClone(valid.canonicalRecord) as unknown as {
      objectRef: string;
      identity: Record<string, unknown>;
      fields: unknown[];
    };
    malformedFieldRecord.fields = [null];
    const cases: Array<{
      name: string;
      input: unknown;
      issueCode: string;
    }> = [
      {
        name: "input",
        input: null,
        issueCode: "malformed_reconciliation_input",
      },
      {
        name: "results",
        input: {
          results: null,
          authorityPolicy: reconciliationAuthorityPolicy,
        },
        issueCode: "malformed_reconciliation_results",
      },
      {
        name: "result",
        input: {
          results: [null],
          authorityPolicy: reconciliationAuthorityPolicy,
        },
        issueCode: "malformed_source_result",
      },
      {
        name: "receipt",
        input: {
          results: [{ receipt: null, canonicalRecord: valid.canonicalRecord }],
          authorityPolicy: reconciliationAuthorityPolicy,
        },
        issueCode: "malformed_source_receipt",
      },
      {
        name: "record",
        input: {
          results: [{ receipt: valid.receipt, canonicalRecord: null }],
          authorityPolicy: reconciliationAuthorityPolicy,
        },
        issueCode: "malformed_canonical_record",
      },
      {
        name: "field",
        input: {
          results: [
            {
              receipt: valid.receipt,
              canonicalRecord: malformedFieldRecord,
            },
          ],
          authorityPolicy: reconciliationAuthorityPolicy,
        },
        issueCode: "malformed_canonical_record",
      },
    ];

    for (const item of cases) {
      let proposal: ReturnType<typeof reconcileCanonicalRecords> | undefined;
      expect(
        () =>
          (proposal = reconcileCanonicalRecords(
            item.input as Parameters<typeof reconcileCanonicalRecords>[0]
          )),
        item.name
      ).not.toThrow();
      expect(proposal?.status, item.name).toBe("rejected");
      expect(
        proposal?.issues.some((issue) => issue.code === item.issueCode),
        item.name
      ).toBe(true);
    }
  });

  it("rejects invalid authority-priority arrays", () => {
    const result = reconciliationResult({
      recordKey: "invalid-priorities",
      authorityRef: "authority:master",
      displayName: "Ada Lovelace",
      conflictPolicy: "prefer_authority",
    });
    const invalidPriorities: unknown[] = [
      [],
      ["authority:master", "authority:master"],
      ["authority:master", 7],
      [" "],
    ];

    for (const priorities of invalidPriorities) {
      const proposal = reconcileCanonicalRecords({
        results: [result],
        authorityPolicy: {
          ...reconciliationAuthorityPolicy,
          prioritiesByDomain: {
            claimant_identity: priorities,
          },
        } as CanonicalAuthorityPolicy,
      });

      expect(proposal.status).toBe("rejected");
      expect(proposal.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "invalid_authority_priority" }),
        ])
      );
      expect(
        proposal.fields.every((candidate) => candidate.selectedValue === null)
      ).toBe(true);
    }
  });

  it("rejects cross-bound provenance forgery even after hashes are recomputed", () => {
    type FieldProvenance =
      ExecuteSourceMappingResult["canonicalRecord"]["fields"][number]["provenance"];
    const mismatches: Array<{
      name: string;
      replacement: Partial<FieldProvenance>;
    }> = [
      { name: "sourceSystem", replacement: { sourceSystem: "forged:source" } },
      {
        name: "sourceLocator",
        replacement: { sourceLocator: "forged://record" },
      },
      {
        name: "sourceRecordKey",
        replacement: { sourceRecordKey: "forged-record" },
      },
      {
        name: "sourceSchemaVersion",
        replacement: { sourceSchemaVersion: "9.9.9" },
      },
      {
        name: "sourcePayloadHash",
        replacement: { sourcePayloadHash: semanticHash("forged-payload") },
      },
      { name: "mappingId", replacement: { mappingId: "forged:mapping" } },
      {
        name: "mappingHash",
        replacement: { mappingHash: semanticHash("forged-mapping") },
      },
      {
        name: "eventTime",
        replacement: { eventTime: "2026-08-30T17:00:00.000Z" },
      },
      {
        name: "observedTime",
        replacement: { observedTime: "2026-08-30T17:00:05.000Z" },
      },
      {
        name: "authenticationState",
        replacement: { authenticationState: "system_asserted" },
      },
      {
        name: "authorityRef",
        replacement: { authorityRef: "authority:forged" },
      },
      {
        name: "dataClassification",
        replacement: { dataClassification: "public" },
      },
      {
        name: "purposeTags",
        replacement: { purposeTags: ["forged_purpose"] },
      },
      {
        name: "retentionPolicy",
        replacement: { retentionPolicy: { schedule: "forged" } },
      },
    ];

    for (const mismatch of mismatches) {
      const forged = structuredClone(
        reconciliationResult({
          recordKey: `forged-${mismatch.name}`,
          authorityRef: "authority:master",
          displayName: "Ada Lovelace",
          conflictPolicy: "prefer_authority",
        })
      );
      const displayNameField = forged.canonicalRecord.fields.find(
        (candidate) =>
          candidate.propertyRef === "benefits:person.display_name"
      )!;
      Object.assign(displayNameField.provenance, mismatch.replacement);
      rehashReconciliationResult(forged);

      const proposal = reconcileCanonicalRecords({
        results: [forged],
        authorityPolicy: reconciliationAuthorityPolicy,
      });

      expect(proposal.status, mismatch.name).toBe("rejected");
      expect(proposal.includedReceiptHashes, mismatch.name).toEqual([]);
      expect(
        proposal.issues.some(
          (issue) => issue.code === "source_field_provenance_mismatch"
        ),
        mismatch.name
      ).toBe(true);
    }

    const reorderedTags = structuredClone(
      reconciliationResult({
        recordKey: "semantic-purpose-tags",
        authorityRef: "authority:master",
        displayName: "Ada Lovelace",
        conflictPolicy: "prefer_authority",
      })
    );
    for (const candidate of reorderedTags.canonicalRecord.fields) {
      candidate.provenance.purposeTags.reverse();
    }
    rehashReconciliationResult(reorderedTags);
    expect(
      reconcileCanonicalRecords({
        results: [reorderedTags],
        authorityPolicy: reconciliationAuthorityPolicy,
      }).status
    ).toBe("proposed");
  });

  it("requires exactly one identity field equal to each identity value", () => {
    const identityProperty = "benefits:person.external_id";
    const base = reconciliationResult({
      recordKey: "identity-contract",
      authorityRef: "authority:master",
      displayName: "Ada Lovelace",
      conflictPolicy: "prefer_authority",
    });
    const missing = structuredClone(base);
    missing.canonicalRecord.fields = missing.canonicalRecord.fields.filter(
      (candidate) => candidate.propertyRef !== identityProperty
    );
    const duplicate = structuredClone(base);
    duplicate.canonicalRecord.fields.push(
      structuredClone(
        duplicate.canonicalRecord.fields.find(
          (candidate) => candidate.propertyRef === identityProperty
        )!
      )
    );
    const contradictory = structuredClone(base);
    contradictory.canonicalRecord.fields.find(
      (candidate) => candidate.propertyRef === identityProperty
    )!.value = "OTHER-999";

    for (const [result, issueCode] of [
      [missing, "missing_canonical_identity_field"],
      [duplicate, "duplicate_canonical_identity_field"],
      [contradictory, "contradictory_canonical_identity_field"],
    ] as const) {
      rehashReconciliationResult(result);
      const proposal = reconcileCanonicalRecords({
        results: [result],
        authorityPolicy: reconciliationAuthorityPolicy,
      });

      expect(proposal.status).toBe("rejected");
      expect(proposal.includedReceiptHashes).toEqual([]);
      expect(proposal.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: issueCode })])
      );
    }
  });

  it("rejects duplicate non-identity fields even after hashes are recomputed", () => {
    const duplicate = structuredClone(
      reconciliationResult({
        recordKey: "duplicate-non-identity-field",
        authorityRef: "authority:master",
        displayName: "Ada Lovelace",
        conflictPolicy: "preserve_all",
      })
    );
    const displayNameField = duplicate.canonicalRecord.fields.find(
      (candidate) => candidate.propertyRef === "benefits:person.display_name"
    )!;
    duplicate.canonicalRecord.fields.push({
      ...structuredClone(displayNameField),
      value: "Augusta Ada King",
    });
    rehashReconciliationResult(duplicate);

    const proposal = reconcileCanonicalRecords({
      results: [duplicate],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(proposal.status).toBe("rejected");
    expect(proposal.includedReceiptHashes).toEqual([]);
    expect(proposal.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "duplicate_canonical_field",
          propertyRef: "benefits:person.display_name",
        }),
      ])
    );
  });

  it("preserves conflicting values without inventing a winner", () => {
    const proposal = reconcileCanonicalRecords({
      results: [
        reconciliationResult({
          recordKey: "preserve-a",
          authorityRef: "authority:master",
          displayName: "Ada Lovelace",
          conflictPolicy: "preserve_all",
        }),
        reconciliationResult({
          recordKey: "preserve-b",
          authorityRef: "authority:secondary",
          displayName: "Augusta Ada King",
          conflictPolicy: "preserve_all",
        }),
      ],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(proposal).toMatchObject({
      status: "proposed",
      humanReviewRequired: false,
    });
    expect(field(proposal)).toMatchObject({
      conflictPolicy: "preserve_all",
      status: "preserved",
      resolution: "preserve_all",
      selectedValue: null,
      selectedValueHash: null,
    });
    expect(field(proposal).candidates).toHaveLength(2);
    expect(proposal.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "conflicting_values_preserved",
          severity: "warning",
        }),
      ])
    );
  });

  it("routes require-review conflicts without selecting a value", () => {
    const proposal = reconcileCanonicalRecords({
      results: [
        reconciliationResult({
          recordKey: "review-a",
          authorityRef: "authority:master",
          displayName: "Ada Lovelace",
          conflictPolicy: "require_review",
        }),
        reconciliationResult({
          recordKey: "review-b",
          authorityRef: "authority:secondary",
          displayName: "Augusta Ada King",
          conflictPolicy: "require_review",
        }),
      ],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(proposal).toMatchObject({
      status: "needs_review",
      humanReviewRequired: true,
    });
    expect(field(proposal)).toMatchObject({
      conflictPolicy: "require_review",
      status: "needs_review",
      resolution: "unresolved",
      selectedValue: null,
    });
    expect(proposal.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "conflicting_values_require_review",
          severity: "review",
        }),
      ])
    );
  });

  it("selects only one value backed by the unique highest-ranked authority", () => {
    const proposal = reconcileCanonicalRecords({
      results: [
        reconciliationResult({
          recordKey: "authority-secondary",
          authorityRef: "authority:secondary",
          displayName: "Secondary Name",
          conflictPolicy: "prefer_authority",
        }),
        reconciliationResult({
          recordKey: "authority-master",
          authorityRef: "authority:master",
          displayName: "Master Name",
          conflictPolicy: "prefer_authority",
        }),
      ],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(proposal.status).toBe("proposed");
    expect(field(proposal)).toMatchObject({
      status: "selected",
      resolution: "preferred_authority",
      selectedValue: "Master Name",
      selectedValueHash: semanticHash("Master Name"),
    });
    expect(field(proposal).candidates).toHaveLength(2);
  });

  it("leaves authority conflicts unresolved when priorities are missing or tied", () => {
    const first = reconciliationResult({
      recordKey: "missing-a",
      authorityRef: "authority:master",
      displayName: "Name A",
      conflictPolicy: "prefer_authority",
    });
    const second = reconciliationResult({
      recordKey: "missing-b",
      authorityRef: "authority:secondary",
      displayName: "Name B",
      conflictPolicy: "prefer_authority",
    });
    const missing = reconcileCanonicalRecords({
      results: [first, second],
      authorityPolicy: {
        ...reconciliationAuthorityPolicy,
        prioritiesByDomain: {},
      },
    });
    const tied = reconcileCanonicalRecords({
      results: [
        reconciliationResult({
          recordKey: "tie-a",
          authorityRef: "authority:master",
          displayName: "Name A",
          conflictPolicy: "prefer_authority",
        }),
        reconciliationResult({
          recordKey: "tie-b",
          authorityRef: "authority:master",
          displayName: "Name B",
          conflictPolicy: "prefer_authority",
        }),
      ],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(field(missing).selectedValue).toBeNull();
    expect(missing.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing_authority_priority" }),
      ])
    );
    expect(field(tied).selectedValue).toBeNull();
    expect(tied.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "authority_priority_tie" }),
      ])
    );
    expect(missing.status).toBe("needs_review");
    expect(tied.status).toBe("needs_review");
  });

  it("does not rank values across mixed authority domains", () => {
    const proposal = reconcileCanonicalRecords({
      results: [
        reconciliationResult({
          recordKey: "mixed-domain-a",
          authorityRef: "authority:master",
          authorityDomain: "claimant_identity",
          displayName: "Name A",
          conflictPolicy: "prefer_authority",
        }),
        reconciliationResult({
          recordKey: "mixed-domain-b",
          authorityRef: "authority:secondary",
          authorityDomain: "alternate_identity",
          displayName: "Name B",
          conflictPolicy: "prefer_authority",
        }),
      ],
      authorityPolicy: {
        ...reconciliationAuthorityPolicy,
        prioritiesByDomain: {
          claimant_identity: ["authority:master", "authority:secondary"],
          alternate_identity: ["authority:secondary", "authority:master"],
        },
      },
    });

    expect(proposal.status).toBe("needs_review");
    expect(field(proposal)).toMatchObject({
      status: "needs_review",
      resolution: "unresolved",
      selectedValue: null,
    });
    expect(proposal.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "mixed_authority_domains" }),
      ])
    );
  });

  it("leaves conflicts unresolved when no evidence has a ranked authority", () => {
    const proposal = reconcileCanonicalRecords({
      results: [
        reconciliationResult({
          recordKey: "unranked-a",
          authorityRef: "authority:unranked-a",
          displayName: "Name A",
          conflictPolicy: "prefer_authority",
        }),
        reconciliationResult({
          recordKey: "unranked-b",
          authorityRef: "authority:unranked-b",
          displayName: "Name B",
          conflictPolicy: "prefer_authority",
        }),
      ],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(proposal.status).toBe("needs_review");
    expect(field(proposal).selectedValue).toBeNull();
    expect(proposal.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "no_ranked_authority_evidence" }),
      ])
    );
  });

  it("preserves upstream review obligations on mapped evidence", () => {
    const upstreamReview = reconciliationResult({
      recordKey: "upstream-review",
      authorityRef: "authority:master",
      displayName: "Ada Lovelace",
      conflictPolicy: "prefer_authority",
      humanCheckpoint: "always",
    });
    expect(upstreamReview.receipt).toMatchObject({
      status: "mapped",
      humanReviewRequired: true,
    });

    const proposal = reconcileCanonicalRecords({
      results: [upstreamReview],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(proposal).toMatchObject({
      status: "needs_review",
      humanReviewRequired: true,
    });
    expect(proposal.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "mapped_source_evidence_requires_review",
        }),
      ])
    );
  });

  it("fails closed when source mappings assert mixed conflict policies", () => {
    const proposal = reconcileCanonicalRecords({
      results: [
        reconciliationResult({
          recordKey: "mixed-a",
          authorityRef: "authority:master",
          displayName: "Name A",
          conflictPolicy: "preserve_all",
        }),
        reconciliationResult({
          recordKey: "mixed-b",
          authorityRef: "authority:secondary",
          displayName: "Name B",
          conflictPolicy: "require_review",
        }),
      ],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(proposal.status).toBe("rejected");
    expect(proposal.humanReviewRequired).toBe(true);
    expect(proposal.fields.every((candidate) => candidate.selectedValue === null)).toBe(
      true
    );
    expect(proposal.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "mixed_field_conflict_policies",
          severity: "error",
        }),
      ])
    );
  });

  it("verifies receipt and canonical-output hashes before using evidence", () => {
    const valid = reconciliationResult({
      recordKey: "integrity-valid",
      authorityRef: "authority:master",
      displayName: "Valid Name",
      conflictPolicy: "prefer_authority",
    });
    const canonicalTamper = structuredClone(
      reconciliationResult({
        recordKey: "integrity-canonical",
        authorityRef: "authority:secondary",
        displayName: "Original Name",
        conflictPolicy: "prefer_authority",
      })
    );
    canonicalTamper.canonicalRecord.fields[0].value = "Tampered Name";
    const receiptTamper = structuredClone(
      reconciliationResult({
        recordKey: "integrity-receipt",
        authorityRef: "authority:secondary",
        displayName: "Receipt Name",
        conflictPolicy: "prefer_authority",
      })
    );
    receiptTamper.receipt.humanReviewRequired =
      !receiptTamper.receipt.humanReviewRequired;

    const proposal = reconcileCanonicalRecords({
      results: [valid, canonicalTamper, receiptTamper],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(proposal.status).toBe("rejected");
    expect(proposal.includedReceiptHashes).toEqual([valid.receipt.receiptHash]);
    expect(proposal.fields.every((candidate) => candidate.selectedValue === null)).toBe(
      true
    );
    expect(proposal.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "invalid_canonical_output_hash" }),
        expect.objectContaining({ code: "invalid_source_receipt_hash" }),
      ])
    );
  });

  it("requires exact canonical object and identity agreement", () => {
    const base = reconciliationResult({
      recordKey: "agreement-base",
      authorityRef: "authority:master",
      displayName: "Name A",
      conflictPolicy: "prefer_authority",
    });
    const objectMismatch = reconcileCanonicalRecords({
      results: [
        base,
        reconciliationResult({
          recordKey: "agreement-object",
          authorityRef: "authority:secondary",
          displayName: "Name B",
          conflictPolicy: "prefer_authority",
          objectRef: "benefits:other-person",
        }),
      ],
      authorityPolicy: reconciliationAuthorityPolicy,
    });
    const identityMismatch = reconcileCanonicalRecords({
      results: [
        base,
        reconciliationResult({
          recordKey: "agreement-identity",
          authorityRef: "authority:secondary",
          displayName: "Name B",
          conflictPolicy: "prefer_authority",
          externalId: "OTHER-999",
        }),
      ],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(objectMismatch).toMatchObject({ status: "rejected", objectRef: "" });
    expect(objectMismatch.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "canonical_object_mismatch" }),
      ])
    );
    expect(identityMismatch).toMatchObject({ status: "rejected", identity: {} });
    expect(identityMismatch.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "canonical_identity_mismatch" }),
      ])
    );
    expect(
      [...objectMismatch.fields, ...identityMismatch.fields].every(
        (candidate) => candidate.selectedValue === null
      )
    ).toBe(true);
  });

  it("excludes quarantined and rejected inputs so they cannot win", () => {
    const accepted = reconciliationResult({
      recordKey: "accepted-evidence",
      authorityRef: "authority:secondary",
      displayName: "Accepted Name",
      conflictPolicy: "prefer_authority",
    });
    const quarantined = reconciliationResult({
      recordKey: "quarantined-evidence",
      authorityRef: "authority:master",
      displayName: "Quarantined Name",
      conflictPolicy: "prefer_authority",
      sourceSchemaVersion: "2.0.0",
    });
    const rejected = reconciliationResult({
      recordKey: "rejected-evidence",
      authorityRef: "authority:master",
      displayName: "Rejected Name",
      conflictPolicy: "prefer_authority",
      sourceSchemaVersion: "2.0.0",
      driftPolicy: "reject",
    });
    expect(quarantined.receipt.status).toBe("quarantined");
    expect(rejected.receipt.status).toBe("rejected");

    const proposal = reconcileCanonicalRecords({
      results: [accepted, quarantined, rejected],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(proposal.status).toBe("needs_review");
    expect(proposal.includedReceiptHashes).toEqual([accepted.receipt.receiptHash]);
    expect(field(proposal)).toMatchObject({
      selectedValue: "Accepted Name",
      resolution: "single_value",
    });
    expect(field(proposal).candidates).toHaveLength(1);
    expect(proposal.issues.filter((issue) => issue.code === "unaccepted_source_evidence_excluded")).toHaveLength(
      2
    );
  });

  it("excludes exact duplicate receipts with a deterministic warning", () => {
    const first = reconciliationResult({
      recordKey: "duplicate-evidence",
      authorityRef: "authority:master",
      displayName: "Ada Lovelace",
      conflictPolicy: "prefer_authority",
    });
    const duplicate = reconciliationResult({
      recordKey: "duplicate-evidence",
      authorityRef: "authority:master",
      displayName: "Ada Lovelace",
      conflictPolicy: "prefer_authority",
      acceptedResult: first,
    });
    expect(duplicate.receipt.status).toBe("duplicate");

    const proposal = reconcileCanonicalRecords({
      results: [duplicate, first],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(proposal.status).toBe("proposed");
    expect(proposal.humanReviewRequired).toBe(false);
    expect(proposal.includedReceiptHashes).toEqual([first.receipt.receiptHash]);
    expect(field(proposal).candidates[0].evidence).toHaveLength(1);
    expect(proposal.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "duplicate_source_evidence_excluded",
          severity: "warning",
        }),
      ])
    );
  });

  it.each([
    ["always", "accepted", true],
    ["none", "draft", true],
    ["on_issue", "accepted", false],
    ["none", "accepted", false],
  ] as const)(
    "preserves mandatory review for replay without the original (%s, %s)",
    (humanCheckpoint, reviewStatus, requiresReview) => {
      const source = {
        recordKey: "event1",
        authorityRef: "authority:master",
        displayName: "Ada",
        conflictPolicy: "prefer_authority" as const,
        humanCheckpoint,
        reviewStatus,
      };
      const original = reconciliationResult(source);
      const replay = reconciliationResult({ ...source, acceptedResult: original });
      const other = reconciliationResult({
        ...source, recordKey: "event2", humanCheckpoint: "on_issue", reviewStatus: "accepted",
      });
      expect(original.receipt.humanReviewRequired).toBe(requiresReview);
      expect(replay.receipt.status).toBe("duplicate");
      expect(replay.receipt.humanReviewRequired).toBe(requiresReview || humanCheckpoint === "on_issue");
      expect(other.receipt.humanReviewRequired).toBe(false);

      const input = { results: [other, replay], authorityPolicy: reconciliationAuthorityPolicy };
      const proposal = reconcileCanonicalRecords(input);
      expect(proposal.status).toBe(requiresReview ? "needs_review" : "proposed");
      expect(proposal.humanReviewRequired).toBe(requiresReview);
      expect(proposal.includedReceiptHashes).toEqual([other.receipt.receiptHash]);
      expect(proposal).toEqual(reconcileCanonicalRecords({ ...input, results: [replay, other] }));
      const checkpoint = replay.receipt.issues.filter(
        ({ code }) => code === "duplicate_source_checkpoint_required"
      );
      expect(checkpoint).toHaveLength(requiresReview ? 1 : 0);
      if (requiresReview) {
        expect(checkpoint[0].severity).toBe("warning");
        expect(proposal.issues).toContainEqual(expect.objectContaining({
          code: "duplicate_source_evidence_requires_review",
          severity: "review",
          receiptHash: replay.receipt.receiptHash,
        }));
      }
    }
  );

  it("keeps new review obligations on an otherwise exact duplicate", () => {
    const mapping = { ...sourceMapping, lateArrivalPolicy: "accept_with_review" as const };
    const first = executeSourceMapping({ mapping, envelope: envelope() });
    const replay = executeSourceMapping({
      mapping,
      envelope: envelope(),
      acceptedIdempotencyRecords: [first.receipt],
      latestAcceptedEventTime: "2026-08-29T18:00:00Z",
    });
    expect(first.receipt.humanReviewRequired).toBe(false);
    expect(replay.receipt).toMatchObject({
      status: "duplicate", lateArrival: true, humanReviewRequired: true,
    });

    const proposal = reconcileCanonicalRecords({
      results: [replay, first],
      authorityPolicy: reconciliationAuthorityPolicy,
    });
    expect(proposal.status).toBe("needs_review");
    expect(proposal.humanReviewRequired).toBe(true);
    expect(proposal.includedReceiptHashes).toEqual([first.receipt.receiptHash]);
    expect(proposal.issues).toContainEqual(expect.objectContaining({
      code: "duplicate_source_evidence_requires_review",
      severity: "review",
      receiptHash: replay.receipt.receiptHash,
    }));
  });

  it.each([
    ["quarantine", "quarantined"],
    ["reject", "rejected"],
  ] as const)(
    "checks confirmed hashes without counting a late %s replay",
    (lateArrivalPolicy, status) => {
      const mapping = { ...sourceMapping, lateArrivalPolicy };
      const first = executeSourceMapping({ mapping, envelope: envelope() });
      const replay = executeSourceMapping({
        mapping,
        envelope: envelope(),
        acceptedIdempotencyRecords: [first.receipt],
        latestAcceptedEventTime: "2026-08-29T18:00:00Z",
      });
      const changed = executeSourceMapping({
        mapping, envelope: envelope({ ...sourcePayload, fullName: "Changed" }),
      });
      expect(replay.receipt).toMatchObject({ status, duplicate: true, lateArrival: true });
      expect(replay.receipt.issues).toContainEqual(expect.objectContaining({
        code: "exact_duplicate_source_record", severity: "warning",
      }));
      expect(changed.receipt.status).toBe("mapped");
      expect(changed.receipt.idempotencyKey).toBe(replay.receipt.idempotencyKey);
      const input = { results: [replay, changed], authorityPolicy: reconciliationAuthorityPolicy };
      const conflict = reconcileCanonicalRecords(input);
      expect(conflict.status).toBe("rejected");
      expect(conflict).toEqual(reconcileCanonicalRecords({ ...input, results: [changed, replay] }));
      expect(conflict.includedReceiptHashes).toEqual([changed.receipt.receiptHash]);
      expect(conflict.issues).toContainEqual(expect.objectContaining({
        code: "conflicting_idempotency_key_reuse", severity: "error",
      }));
      expect(conflict.issues).toContainEqual(expect.objectContaining({
        code: "unaccepted_source_evidence_excluded", receiptHash: replay.receipt.receiptHash,
      }));
      expect(conflict.fields.every(({ selectedValue }) => selectedValue === null)).toBe(true);
      expect(field(conflict).candidates.map(({ value }) => value)).toEqual(["Changed"]);

      const matching = reconcileCanonicalRecords({ ...input, results: [replay, first] });
      expect(matching.status).toBe("needs_review");
      expect(matching.includedReceiptHashes).toEqual([first.receipt.receiptHash]);
      expect(field(matching).candidates[0].evidence).toHaveLength(1);
    }
  );

  it("does not treat key-only or rejected conflicting replays as confirmed hashes", () => {
    const first = executeSourceMapping({ mapping: sourceMapping, envelope: envelope() });
    const changed = {
      mapping: sourceMapping,
      envelope: envelope({ ...sourcePayload, fullName: "Changed" }),
    };
    const keyOnly = executeSourceMapping({
      ...changed, seenIdempotencyKeys: [first.receipt.idempotencyKey],
    });
    const rejected = executeSourceMapping({
      ...changed, acceptedIdempotencyRecords: [first.receipt],
    });
    expect(keyOnly.receipt).toMatchObject({ status: "quarantined", duplicate: true });
    expect(rejected.receipt).toMatchObject({ status: "rejected", duplicate: true });
    const proposal = reconcileCanonicalRecords({
      results: [first, keyOnly, rejected],
      authorityPolicy: reconciliationAuthorityPolicy,
    });
    expect(proposal.status).toBe("needs_review");
    expect(proposal.includedReceiptHashes).toEqual([first.receipt.receiptHash]);
    expect(field(proposal).selectedValue).toBe("Ada Lovelace");
  });

  it("counts parallel mappings once across watermarks and retains late review", () => {
    const mapping = { ...sourceMapping, lateArrivalPolicy: "accept_with_review" as const };
    const onTime = executeSourceMapping({ mapping, envelope: envelope() });
    const late = executeSourceMapping({
      mapping,
      envelope: envelope(),
      latestAcceptedEventTime: "2026-08-29T18:00:00Z",
    });
    expect(onTime.receipt).toMatchObject({
      status: "mapped", humanReviewRequired: false,
    });
    expect(late.receipt).toMatchObject({
      status: "mapped", lateArrival: true, humanReviewRequired: true,
      idempotencyKey: onTime.receipt.idempotencyKey,
      sourcePayloadHash: onTime.receipt.sourcePayloadHash,
      canonicalOutputHash: onTime.receipt.canonicalOutputHash,
    });
    const input = { results: [onTime, late], authorityPolicy: reconciliationAuthorityPolicy };
    const proposal = reconcileCanonicalRecords(input);
    expect(proposal).toEqual(reconcileCanonicalRecords({ ...input, results: [late, onTime] }));
    expect(proposal.status).toBe("needs_review");
    expect(proposal.inputReceiptHashes).toEqual(
      [onTime.receipt.receiptHash, late.receipt.receiptHash].sort()
    );
    expect(proposal.includedReceiptHashes).toEqual([proposal.inputReceiptHashes[0]]);
    expect(proposal.issues).toContainEqual(expect.objectContaining({
      code: "mapped_source_evidence_requires_review",
      receiptHash: late.receipt.receiptHash,
    }));
    expect(proposal.issues).toContainEqual(expect.objectContaining({
      code: "duplicate_source_evidence_excluded",
      severity: "warning",
      receiptHash: proposal.inputReceiptHashes[1],
    }));
    expect(proposal.fields).toHaveLength(4);
    for (const item of proposal.fields) {
      expect(item.candidates[0].evidence.map((evidence) => evidence.receiptHash))
        .toEqual(proposal.includedReceiptHashes);
    }
  });

  it.each([
    ["payload", { displayName: "Different Name" }],
    ["provenance", { authorityRef: "authority:secondary" }],
  ] as const)("rejects changed %s under a key confirmed by a duplicate", (kind, changes) => {
    const original = {
      recordKey: "confirmed-replay", authorityRef: "authority:master",
      displayName: "Ada Lovelace", conflictPolicy: "prefer_authority" as const,
    };
    const duplicate = reconciliationResult({
      ...original, acceptedResult: reconciliationResult(original),
    });
    const changed = reconciliationResult({ ...original, ...changes });
    expect(duplicate.receipt.status).toBe("duplicate");
    expect(changed.receipt.status).toBe("mapped");
    expect(duplicate.receipt.idempotencyKey).toBe(changed.receipt.idempotencyKey);
    expect(duplicate.receipt.sourcePayloadHash === changed.receipt.sourcePayloadHash)
      .toBe(kind === "provenance");
    expect(duplicate.receipt.canonicalOutputHash).not.toBe(changed.receipt.canonicalOutputHash);

    const input = { results: [duplicate, changed], authorityPolicy: reconciliationAuthorityPolicy };
    const proposal = reconcileCanonicalRecords(input);
    expect(proposal).toEqual(reconcileCanonicalRecords({ ...input, results: [changed, duplicate] }));
    expect(proposal.status).toBe("rejected");
    expect(proposal.issues).toContainEqual(expect.objectContaining({
      code: "conflicting_idempotency_key_reuse", severity: "error",
    }));
    expect(proposal.includedReceiptHashes).toEqual([changed.receipt.receiptHash]);
    expect(proposal.fields.every((item) => item.selectedValue === null)).toBe(true);
  });

  it("counts a repeated mapped receipt only once", () => {
    const mapped = reconciliationResult({
      recordKey: "repeated-mapped-receipt",
      authorityRef: "authority:master",
      displayName: "Ada Lovelace",
      conflictPolicy: "prefer_authority",
    });

    const proposal = reconcileCanonicalRecords({
      results: [mapped, mapped],
      authorityPolicy: reconciliationAuthorityPolicy,
    });

    expect(proposal).toMatchObject({
      status: "proposed",
      humanReviewRequired: false,
      includedReceiptHashes: [mapped.receipt.receiptHash],
    });
    expect(proposal.inputReceiptHashes).toEqual([
      mapped.receipt.receiptHash,
      mapped.receipt.receiptHash,
    ]);
    expect(field(proposal).candidates[0].evidence).toHaveLength(1);
    expect(proposal.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "repeated_input_receipt_excluded",
          severity: "warning",
        }),
      ])
    );
  });
});

describe("entity resolution", () => {
  it("validates explicit and defaulted threshold pairs before linking", () => {
    const common = {
      sourceEntityKey: "case", identifiers: { a: "A", b: "B" },
      candidates: [{ entityKey: "one", identifiers: { a: "A" } }],
      rules: [{ identifier: "a", weight: 9 }, { identifier: "b", weight: 1 }],
    };
    for (const controls of [
      { reviewThreshold: 0.95 }, { reviewThreshold: 0.95, automaticMatchThreshold: 0.9 },
      { automaticMatchThreshold: 0.4 },
    ]) {
      expect(resolveEntityCandidates({ ...common, ...controls })).toMatchObject({
        status: "needs_review", invalidThresholdCount: 1, humanReviewRequired: true,
      });
    }
    expect(resolveEntityCandidates({ ...common, reviewThreshold: 0.9 }).status).toBe("matched");
    const combined = {
      ...common, candidates: [...common.candidates, { entityKey: "two", identifiers: common.identifiers }],
    };
    expect(resolveEntityCandidates({ ...combined, ambiguityMargin: 0.1 }).status).toBe("matched");
    expect(resolveEntityCandidates({ ...combined, ambiguityMargin: 0.100001 }).status).toBe("needs_review");
  });

  it("compares decimal match and ambiguity thresholds without rounding a near miss upward", () => {
    const input={sourceEntityKey:"case",identifiers:{a:"A",b:"B"},rules:[{identifier:"a",weight:9},{identifier:"b",weight:1}],
      candidates:[{entityKey:"best",identifiers:{a:"A",b:"B"}},{entityKey:"runner",identifiers:{a:"A"}}]};
    expect(resolveEntityCandidates({...input,ambiguityMargin:0.1}).status).toBe("matched");
    expect(resolveEntityCandidates({...input,ambiguityMargin:0.10000000000000002}).status).toBe("needs_review");
    // Exact decimal ratio is slightly below 0.1; the old 15-digit
    // subtraction rounding turned it into an apparent equality.
    const nearMiss={...input,rules:[{identifier:"a",weight:9.000000000000002},{identifier:"b",weight:0.9999999999999999}]};
    expect(resolveEntityCandidates({...nearMiss,ambiguityMargin:0.1}).status).toBe("needs_review");
    const bad={...input,identifiers:{a:Number.MAX_SAFE_INTEGER+1,b:"B"},candidates:[{entityKey:"best",identifiers:{a:Number.MAX_SAFE_INTEGER+1,b:"B"}}]};
    expect(resolveEntityCandidates(bad).status).not.toBe("matched");
  });
  const rules = [
    {
      identifier: "beneficiary_id",
      weight: 0.7,
      requiredForAutomaticMatch: true,
      caseInsensitive: true,
    },
    { identifier: "birth_date", weight: 0.3 },
  ];

  it("does not match identifiers supplied through prototype getters", () => {
    class PrototypeIdentifiers {
      [key: string]: string;
      get beneficiary_id() { return "AB-123"; }
      get birth_date() { return "1980-01-02"; }
    }
    class OtherPrototypeIdentifiers {
      [key: string]: string;
      get beneficiary_id() { return "DIFFERENT"; }
      get birth_date() { return "1999-12-31"; }
    }
    const decision = resolveEntityCandidates({
      sourceEntityKey: "source:prototype-identifiers",
      identifiers: new PrototypeIdentifiers(),
      candidates: [
        {
          entityKey: "canonical:prototype-identifiers",
          identifiers: new PrototypeIdentifiers(),
        },
      ],
      rules,
      automaticMatchThreshold: 0.9,
      reviewThreshold: 0.5,
      ambiguityMargin: 0.1,
    });
    const other = resolveEntityCandidates({
      sourceEntityKey: "source:prototype-identifiers",
      identifiers: new OtherPrototypeIdentifiers(),
      candidates: [
        {
          entityKey: "canonical:prototype-identifiers",
          identifiers: new OtherPrototypeIdentifiers(),
        },
      ],
      rules,
      automaticMatchThreshold: 0.9,
      reviewThreshold: 0.5,
      ambiguityMargin: 0.1,
    });

    expect(decision).toMatchObject({
      status: "new_entity",
      targetEntityKey: null,
      humanReviewRequired: true,
      candidates: [
        expect.objectContaining({
          entityKey: "canonical:prototype-identifiers",
          score: 0,
          matchedIdentifiers: [],
        }),
      ],
    });
    expect(other.status).toBe("new_entity");
    expect(other.inputHash).toBe(decision.inputHash);
  });

  it("automatically selects one unambiguous candidate without mutating entities", () => {
    const input = {
      sourceEntityKey: "source:person-1",
      identifiers: {
        beneficiary_id: " AB-123 ",
        birth_date: "1980-01-02",
      },
      candidates: [
        {
          entityKey: "canonical:partial",
          identifiers: {
            beneficiary_id: "different",
            birth_date: "1980-01-02",
          },
        },
        {
          entityKey: "canonical:ada",
          identifiers: {
            beneficiary_id: "ab-123",
            birth_date: "1980-01-02",
          },
        },
      ],
      rules,
    };
    const original = structuredClone(input);

    const decision = resolveEntityCandidates(input);
    const reordered = resolveEntityCandidates({
      ...input,
      candidates: [...input.candidates].reverse(),
      rules: [...input.rules].reverse(),
    });

    expect(decision).toEqual(reordered);
    expect(input).toEqual(original);
    expect(decision).toMatchObject({
      status: "matched",
      targetEntityKey: "canonical:ada",
      humanReviewRequired: false,
      reversible: true,
      thresholds: {
        automaticMatch: 0.9,
        review: 0.5,
        ambiguityMargin: 0.1,
      },
    });
    expect(decision.inputHash).toMatch(/^[a-f0-9]{64}$/);
    expect(decision.rulesHash).toBe(
      semanticHash(
        [...rules].sort(
          (left, right) =>
            compareCanonicalStrings(left.identifier, right.identifier) ||
            compareCanonicalStrings(
              JSON.stringify(left),
              JSON.stringify(right)
            )
        )
      )
    );
    const { decisionHash, ...decisionWithoutHash } = decision;
    expect(decisionHash).toBe(semanticHash(decisionWithoutHash));
  });

  it("routes equally strong candidates to review instead of silently merging", () => {
    const decision = resolveEntityCandidates({
      sourceEntityKey: "source:person-ambiguous",
      identifiers: {
        beneficiary_id: "AB-123",
        birth_date: "1980-01-02",
      },
      candidates: [
        {
          entityKey: "canonical:b",
          identifiers: {
            beneficiary_id: "AB-123",
            birth_date: "1980-01-02",
          },
        },
        {
          entityKey: "canonical:a",
          identifiers: {
            beneficiary_id: "AB-123",
            birth_date: "1980-01-02",
          },
        },
      ],
      rules,
    });

    expect(decision).toMatchObject({
      status: "needs_review",
      targetEntityKey: "canonical:a",
      humanReviewRequired: true,
      reversible: true,
    });
    expect(decision.candidates.map((candidate) => candidate.entityKey)).toEqual([
      "canonical:a",
      "canonical:b",
    ]);
  });

  it("proposes a new entity when no candidate clears the review threshold", () => {
    const decision = resolveEntityCandidates({
      sourceEntityKey: "source:new-person",
      identifiers: {
        beneficiary_id: "NEW-999",
        birth_date: "1999-09-09",
      },
      candidates: [
        {
          entityKey: "canonical:other",
          identifiers: {
            beneficiary_id: "OLD-111",
            birth_date: "1970-01-01",
          },
        },
      ],
      rules,
    });

    expect(decision).toMatchObject({
      status: "new_entity",
      targetEntityKey: null,
      humanReviewRequired: true,
      reversible: true,
    });
    expect(decision.candidates[0]?.score).toBe(0);
  });

  it("does not treat null or blank identifiers as matching evidence", () => {
    for (const emptyIdentifier of [null, "", "   "] as const) {
      const decision = resolveEntityCandidates({
        sourceEntityKey: "source:empty-identifier",
        identifiers: { beneficiary_id: emptyIdentifier },
        candidates: [
          {
            entityKey: "canonical:empty-identifier",
            identifiers: { beneficiary_id: emptyIdentifier },
          },
        ],
        rules: [
          {
            identifier: "beneficiary_id",
            weight: 1,
            requiredForAutomaticMatch: true,
          },
        ],
      });

      expect(decision).toMatchObject({
        status: "new_entity",
        targetEntityKey: null,
        humanReviewRequired: true,
      });
      expect(decision.candidates[0]).toMatchObject({
        score: 0,
        requiredMatchesSatisfied: false,
      });
    }
  });

  it("fails safely when rules or thresholds contain no valid evidence controls", () => {
    const decision = resolveEntityCandidates({
      sourceEntityKey: "source:no-evidence",
      identifiers: {},
      candidates: [{ entityKey: "canonical:no-evidence", identifiers: {} }],
      rules: [],
      automaticMatchThreshold: 0,
      reviewThreshold: 0,
      ambiguityMargin: -1,
    });

    expect(decision).toMatchObject({
      status: "new_entity",
      targetEntityKey: null,
      humanReviewRequired: true,
    });
    expect(decision.candidates[0]?.score).toBe(0);
  });

  it("does not discard an invalid required rule and silently auto-match", () => {
    const decision = resolveEntityCandidates({
      sourceEntityKey: "source:mixed-rules",
      identifiers: { ssn: "111", name: "Sample Person" },
      candidates: [
        {
          entityKey: "canonical:mixed-rules",
          identifiers: { ssn: "999", name: "Sample Person" },
        },
      ],
      rules: [
        {
          identifier: "ssn",
          weight: 0,
          requiredForAutomaticMatch: true,
        },
        { identifier: "name", weight: 1 },
      ],
    });

    expect(decision).toMatchObject({
      status: "needs_review",
      targetEntityKey: "canonical:mixed-rules",
      humanReviewRequired: true,
      invalidRuleCount: 1,
    });
    expect(decision.rationale).toContain("rule is invalid");
  });

  it("rejects duplicate rule identifiers without amplifying their evidence", () => {
    const input = {
      sourceEntityKey: "source:duplicate-rules",
      identifiers: {
        beneficiary_id: "AB-123",
        birth_date: "1980-01-02",
      },
      candidates: [
        {
          entityKey: "canonical:duplicate-rules",
          identifiers: {
            beneficiary_id: "AB-123",
            birth_date: "different",
          },
        },
      ],
      rules: [
        { identifier: "beneficiary_id", weight: 0.4 },
        { identifier: "beneficiary_id", weight: 0.4 },
        { identifier: "birth_date", weight: 0.6 },
      ],
    };

    const decision = resolveEntityCandidates(input);
    const reordered = resolveEntityCandidates({
      ...input,
      rules: [...input.rules].reverse(),
    });

    expect(decision).toEqual(reordered);
    expect(decision).toMatchObject({
      status: "new_entity",
      targetEntityKey: null,
      humanReviewRequired: true,
      invalidRuleCount: 2,
    });
    expect(decision.candidates[0]).toMatchObject({
      score: 0,
      matchedIdentifiers: [],
      mismatchedIdentifiers: ["birth_date"],
    });
    expect(decision.rationale).toContain("invalid");
  });

  it("never selects blank source or candidate entity keys automatically", () => {
    const baseInput = {
      sourceEntityKey: "source:valid",
      identifiers: { beneficiary_id: "AB-123" },
      candidates: [
        {
          entityKey: "canonical:valid",
          identifiers: { beneficiary_id: "AB-123" },
        },
      ],
      rules: [
        {
          identifier: "beneficiary_id",
          weight: 1,
          requiredForAutomaticMatch: true,
        },
      ],
    };
    const blankSource = resolveEntityCandidates({
      ...baseInput,
      sourceEntityKey: " ",
    });
    const blankCandidate = resolveEntityCandidates({
      ...baseInput,
      candidates: [
        { entityKey: " ", identifiers: { beneficiary_id: "AB-123" } },
      ],
    });

    expect(blankSource.status).not.toBe("matched");
    expect(blankSource.humanReviewRequired).toBe(true);
    expect(blankCandidate.status).not.toBe("matched");
    expect(blankCandidate.humanReviewRequired).toBe(true);
  });

  it("does not let a zero ambiguity margin auto-select tied candidates", () => {
    const decision = resolveEntityCandidates({
      sourceEntityKey: "source:tied",
      identifiers: { beneficiary_id: "AB-123" },
      candidates: [
        { entityKey: "canonical:a", identifiers: { beneficiary_id: "AB-123" } },
        { entityKey: "canonical:b", identifiers: { beneficiary_id: "AB-123" } },
      ],
      rules: [
        {
          identifier: "beneficiary_id",
          weight: 1,
          requiredForAutomaticMatch: true,
        },
      ],
      ambiguityMargin: 0,
    });

    expect(decision).toMatchObject({
      status: "needs_review",
      humanReviewRequired: true,
    });
  });

  it("orders tied non-ASCII entity keys by canonical code-point order", () => {
    const decision = resolveEntityCandidates({
      sourceEntityKey: "source:canonical-order",
      identifiers: { identifier: "same" },
      candidates: [
        { entityKey: "entity:ä", identifiers: { identifier: "same" } },
        { entityKey: "entity:a", identifiers: { identifier: "same" } },
        { entityKey: "entity:Z", identifiers: { identifier: "same" } },
      ],
      rules: [{ identifier: "identifier", weight: 1 }],
    });

    expect(decision.status).toBe("needs_review");
    expect(decision.candidates.map((candidate) => candidate.entityKey)).toEqual([
      "entity:Z",
      "entity:a",
      "entity:ä",
    ]);
  });

  it("prohibits automatic matching when a supplied threshold is invalid", () => {
    const decision = resolveEntityCandidates({
      sourceEntityKey: "source:invalid-threshold",
      identifiers: { beneficiary_id: "AB-123" },
      candidates: [
        {
          entityKey: "canonical:exact",
          identifiers: { beneficiary_id: "AB-123" },
        },
      ],
      rules: [
        {
          identifier: "beneficiary_id",
          weight: 1,
          requiredForAutomaticMatch: true,
        },
      ],
      automaticMatchThreshold: 2,
    });

    expect(decision).toMatchObject({
      status: "needs_review",
      targetEntityKey: "canonical:exact",
      humanReviewRequired: true,
      invalidThresholdCount: 1,
      thresholds: {
        automaticMatch: 0.9,
        review: 0.5,
        ambiguityMargin: 0.1,
      },
    });
    expect(decision.rationale).toContain("threshold is invalid");
  });

  it("returns deterministic review-safe decisions for malformed entity shapes", () => {
    const malformed = {
      sourceEntityKey: "source:malformed",
      identifiers: { beneficiary_id: "AB-123" },
      candidates: [
        {
          entityKey: "canonical:malformed",
          identifiers: null,
        },
      ],
      rules: null,
    } as unknown as Parameters<typeof resolveEntityCandidates>[0];

    const first = resolveEntityCandidates(malformed);
    const second = resolveEntityCandidates(structuredClone(malformed));
    const missing = resolveEntityCandidates(
      null as unknown as Parameters<typeof resolveEntityCandidates>[0]
    );

    expect(first).toEqual(second);
    expect(first).toMatchObject({
      status: "new_entity",
      targetEntityKey: null,
      humanReviewRequired: true,
      invalidRuleCount: 1,
      invalidInputCount: 1,
    });
    expect(missing).toMatchObject({
      status: "new_entity",
      sourceEntityKey: "",
      targetEntityKey: null,
      humanReviewRequired: true,
      invalidRuleCount: 1,
    });
    expect(missing.invalidInputCount).toBeGreaterThan(0);
  });
});
