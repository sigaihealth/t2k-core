import { describe, expect, it } from "vitest";

import { compareCanonicalStrings, semanticHash } from "../compiler.js";
import {
  evaluatePurposeLimitedAccess,
  type PurposeLimitedAccessPolicy,
  type PurposeLimitedAccessRequest,
} from "../reference-access.js";

const policy: PurposeLimitedAccessPolicy = {
  policyId: "benefits:purpose-limited-access",
  policyVersion: "1.0.0",
  defaultEffect: "deny",
  rules: [
    {
      ruleId: "allow-assigned-benefit-work",
      effect: "allow",
      roles: ["benefits_technician"],
      purposes: ["benefit_adjudication"],
      dataCategories: ["identity", "benefit_record"],
      jurisdictions: ["US-WA"],
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveTo: "2027-01-01T00:00:00.000Z",
      reason: "Assigned technicians may use the minimum data needed for adjudication.",
    },
    {
      ruleId: "deny-self-record",
      effect: "deny",
      roles: ["benefits_technician"],
      purposes: ["benefit_adjudication"],
      subjectRelationships: ["self"],
      dataCategories: ["identity", "benefit_record"],
      jurisdictions: ["US-WA"],
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveTo: "2027-01-01T00:00:00.000Z",
      reason: "Technicians may not access their own record.",
    },
  ],
};

const request: PurposeLimitedAccessRequest = {
  requestKey: "access-request-001",
  principalId: "user:technician-7",
  principalRoles: ["benefits_technician"],
  purpose: "benefit_adjudication",
  subjectRef: "beneficiary:123",
  subjectRelationship: "assigned_case",
  dataCategories: ["identity", "benefit_record"],
  jurisdiction: "US-WA",
  requestedAt: "2026-08-29T18:00:00.000Z",
  sourceRecordRefs: ["source:claim-2", "source:claim-1"],
  attributes: { deviceTrust: "managed" },
};

describe("purpose-limited access", () => {
  it.each([null, false, 0, ""])("denies when an allow coexists with %j", (invalid) => {
    const rules = [invalid, ...policy.rules] as PurposeLimitedAccessPolicy["rules"];
    const receipt = evaluatePurposeLimitedAccess({ ...policy, rules }, request);
    expect(receipt).toMatchObject({
      decision: "deny", reasonCode: "invalid_policy_rule", matchedRuleId: null,
    });
    expect(evaluatePurposeLimitedAccess({ ...policy, rules: rules.reverse() }, request))
      .toEqual(receipt);
  });

  it("rejects lossy fractions before testing the effective window", () => {
    const time = "2026-08-29T18:00:00.";
    const evaluate = (fraction: string) => evaluatePurposeLimitedAccess(policy, {
      ...request, requestedAt: time + fraction + "Z",
    });
    for (const fraction of ["1", "12", "123", "123000"]) {
      expect(evaluate(fraction).decision).toBe("allow");
    }
    for (const fraction of ["0001", "123001", "1230000001"]) {
      expect(evaluate(fraction).reasonCode).toBe("invalid_request_time");
    }
    const rules = [{ ...policy.rules[0], effectiveFrom: time + "000900Z" }];
    expect(evaluatePurposeLimitedAccess({ ...policy, rules }, request).reasonCode)
      .toBe("invalid_policy_time");
  });

  it("accepts class instances whose contract is enumerable own JSON data", () => {
    class OwnDataPolicy implements PurposeLimitedAccessPolicy {
      policyId = policy.policyId;
      policyVersion = policy.policyVersion;
      defaultEffect = "deny" as const;
      rules = structuredClone(policy.rules);
    }

    expect(evaluatePurposeLimitedAccess(new OwnDataPolicy(), request)).toEqual(
      evaluatePurposeLimitedAccess(policy, request)
    );
  });

  it("fails closed on prototype-backed or accessor-backed policy data", () => {
    class InheritedAllowRule {
      get ruleId() { return "inherited"; }
      get effect() { return "allow" as const; }
      get roles() { return ["benefits_technician"]; }
      get purposes() { return ["benefit_adjudication"]; }
      get dataCategories() { return ["identity", "benefit_record"]; }
      get jurisdictions() { return ["US-WA"]; }
      get reason() { return "Inherited getters must not authorize access."; }
    }
    class InheritedDenyRule {
      get ruleId() { return "inherited"; }
      get effect() { return "deny" as const; }
      get roles() { return ["benefits_technician"]; }
      get purposes() { return ["benefit_adjudication"]; }
      get dataCategories() { return ["identity", "benefit_record"]; }
      get jurisdictions() { return ["US-WA"]; }
      get reason() { return "Inherited getters must not affect access."; }
    }
    const inherited = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: [new InheritedAllowRule()],
      } as PurposeLimitedAccessPolicy,
      request
    );
    const inheritedDeny = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: [new InheritedDenyRule()],
      } as PurposeLimitedAccessPolicy,
      request
    );

    const accessorRule = { ...policy.rules[0] };
    let getterInvocations = 0;
    Object.defineProperty(accessorRule, "effect", {
      enumerable: true,
      get: () => {
        getterInvocations += 1;
        return "allow";
      },
    });
    const accessor = evaluatePurposeLimitedAccess(
      { ...policy, rules: [accessorRule] },
      request
    );

    expect(inherited).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_rule",
      matchedRuleId: null,
    });
    expect(inheritedDeny).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_rule",
      matchedRuleId: null,
    });
    expect(inheritedDeny.policyHash).toBe(inherited.policyHash);
    expect(accessor).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_rule",
      matchedRuleId: null,
    });
    expect(inherited.policyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(accessor.policyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(getterInvocations).toBe(0);
  });

  it("preserves transparent proxy data and fails closed on revoked proxies or sparse arrays", () => {
    const proxiedPolicy = new Proxy(policy, {});
    const revocable = Proxy.revocable(policy, {});
    revocable.revoke();
    const sparseRoles: string[] = [];
    sparseRoles.length = 1;

    expect(evaluatePurposeLimitedAccess(proxiedPolicy, request)).toEqual(
      evaluatePurposeLimitedAccess(policy, request)
    );
    expect(() =>
      evaluatePurposeLimitedAccess(revocable.proxy, request)
    ).not.toThrow();
    expect(evaluatePurposeLimitedAccess(revocable.proxy, request)).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_rule",
    });
    expect(
      evaluatePurposeLimitedAccess(policy, {
        ...request,
        principalRoles: sparseRoles,
      })
    ).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_request",
    });
  });

  it("allows an active purpose match and emits a deterministic disclosure receipt", () => {
    const first = evaluatePurposeLimitedAccess(policy, request);
    const second = evaluatePurposeLimitedAccess(
      { ...structuredClone(policy), rules: [...policy.rules].reverse() },
      {
        ...structuredClone(request),
        principalRoles: [...request.principalRoles].reverse(),
        dataCategories: [...request.dataCategories].reverse(),
        sourceRecordRefs: [...request.sourceRecordRefs].reverse(),
      }
    );

    const canonicalPolicy = {
      ...policy,
      rules: [...policy.rules].sort((left, right) =>
        compareCanonicalStrings(left.ruleId, right.ruleId)
      ),
    };
    const canonicalRequest = {
      ...request,
      principalRoles: [...request.principalRoles].sort(compareCanonicalStrings),
      dataCategories: [...request.dataCategories].sort(compareCanonicalStrings),
      sourceRecordRefs: [...request.sourceRecordRefs].sort(compareCanonicalStrings),
    };

    expect(first).toEqual(second);
    expect(first).toMatchObject({
      decision: "allow",
      reasonCode: "explicit_allow",
      matchedRuleId: "allow-assigned-benefit-work",
      policyId: policy.policyId,
      policyVersion: policy.policyVersion,
      policyHash: semanticHash(canonicalPolicy),
      requestKey: request.requestKey,
      requestHash: semanticHash(canonicalRequest),
      principalId: request.principalId,
      purpose: request.purpose,
      subjectRef: request.subjectRef,
      subjectRelationship: request.subjectRelationship,
      dataCategories: ["benefit_record", "identity"],
      sourceRecordRefs: ["source:claim-1", "source:claim-2"],
    });
    const { receiptHash, ...receiptWithoutHash } = first;
    expect(receiptHash).toBe(semanticHash(receiptWithoutHash));
  });

  it("canonicalizes duplicate rule IDs before selecting a deterministic reason", () => {
    const duplicateIdPolicy: PurposeLimitedAccessPolicy = {
      ...policy,
      rules: [
        { ...policy.rules[0], reason: "Reason Z" },
        { ...policy.rules[0], reason: "Reason A" },
      ],
    };
    const first = evaluatePurposeLimitedAccess(duplicateIdPolicy, request);
    const reversed = evaluatePurposeLimitedAccess(
      { ...duplicateIdPolicy, rules: [...duplicateIdPolicy.rules].reverse() },
      request
    );

    expect(first).toEqual(reversed);
    expect(first.decision).toBe("allow");
  });

  it("applies default deny when the requested purpose is not authorized", () => {
    const receipt = evaluatePurposeLimitedAccess(policy, {
      ...request,
      purpose: "workforce_analytics",
    });

    expect(receipt).toMatchObject({
      decision: "deny",
      reasonCode: "default_deny",
      matchedRuleId: null,
    });
  });

  it("does not let a partial category match authorize a broader disclosure", () => {
    const receipt = evaluatePurposeLimitedAccess(policy, {
      ...request,
      dataCategories: ["identity", "benefit_record", "medical_record"],
    });

    expect(receipt).toMatchObject({
      decision: "deny",
      reasonCode: "default_deny",
      matchedRuleId: null,
    });
  });

  it("does not confuse a missing attribute with the literal string undefined", () => {
    const receipt = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: [
          {
            ...policy.rules[0],
            attributeEquals: { deviceTrust: "undefined" },
          },
        ],
      },
      { ...request, attributes: {} }
    );

    expect(receipt).toMatchObject({
      decision: "deny",
      reasonCode: "default_deny",
      matchedRuleId: null,
    });
  });

  it("treats present empty or malformed rule selectors as invalid, not wildcards", () => {
    const emptyRoles = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: [{ ...policy.rules[0], roles: [] }],
      },
      { ...request, principalRoles: ["outsider"] }
    );
    const malformedDeny = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: [
          policy.rules[0],
          {
            ...policy.rules[1],
            roles: null,
            subjectRelationships: ["assigned_case"],
          } as unknown as PurposeLimitedAccessPolicy["rules"][number],
        ],
      },
      request
    );

    expect(emptyRoles).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_rule",
      matchedRuleId: "allow-assigned-benefit-work",
    });
    expect(malformedDeny).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_rule",
      matchedRuleId: "deny-self-record",
    });
  });

  it("fails closed when selector keys are misspelled", () => {
    const misspelledPurpose = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: [
          {
            ...policy.rules[0],
            purposes: undefined,
            purpose: ["benefit_adjudication"],
          } as unknown as PurposeLimitedAccessPolicy["rules"][number],
        ],
      },
      { ...request, purpose: "marketing" }
    );
    const misspelledDataCategory = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: [
          {
            ...policy.rules[0],
            dataCategories: undefined,
            dataCategory: ["identity"],
          } as unknown as PurposeLimitedAccessPolicy["rules"][number],
        ],
      },
      { ...request, dataCategories: ["medical_record"] }
    );

    expect(misspelledPurpose).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_rule",
      matchedRuleId: "allow-assigned-benefit-work",
    });
    expect(misspelledDataCategory).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_rule",
      matchedRuleId: "allow-assigned-benefit-work",
    });
  });

  it("rejects an explicitly empty attribute constraint", () => {
    const receipt = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: [{ ...policy.rules[0], attributeEquals: {} }],
      },
      request
    );

    expect(receipt).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_rule",
    });
  });

  it("treats omitted effective bounds as an unbounded active rule", () => {
    const unboundedPolicy: PurposeLimitedAccessPolicy = {
      ...policy,
      rules: [
        {
          ...policy.rules[0],
          effectiveFrom: undefined,
          effectiveTo: undefined,
        },
      ],
    };
    const receipt = evaluatePurposeLimitedAccess(unboundedPolicy, request);

    expect(receipt).toMatchObject({
      decision: "allow",
      reasonCode: "explicit_allow",
      matchedRuleId: "allow-assigned-benefit-work",
    });
  });

  it("gives an explicit deny precedence over a matching allow", () => {
    const receipt = evaluatePurposeLimitedAccess(policy, {
      ...request,
      subjectRelationship: "self",
    });

    expect(receipt).toMatchObject({
      decision: "deny",
      reasonCode: "explicit_deny",
      matchedRuleId: "deny-self-record",
      reason: "Technicians may not access their own record.",
    });
  });

  it("treats the effective-to boundary as expired and fails closed", () => {
    const receipt = evaluatePurposeLimitedAccess(policy, {
      ...request,
      requestedAt: "2027-01-01T00:00:00.000Z",
    });

    expect(receipt).toMatchObject({
      decision: "deny",
      reasonCode: "default_deny",
      matchedRuleId: null,
    });
  });

  it("fails closed on malformed policy or request timestamps", () => {
    const malformedRule = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: [
          {
            ...policy.rules[0],
            effectiveFrom: "not-a-time",
          },
        ],
      },
      request
    );
    const malformedRequest = evaluatePurposeLimitedAccess(policy, {
      ...request,
      requestedAt: "not-a-time",
    });

    expect(malformedRule.reasonCode).toBe("invalid_policy_time");
    expect(malformedRequest.reasonCode).toBe("invalid_request_time");
    expect(malformedRequest.decision).toBe("deny");
  });

  it("rejects timezone-less request and policy timestamps", () => {
    const timezoneLessRequest = evaluatePurposeLimitedAccess(policy, {
      ...request,
      requestedAt: "2026-08-29T18:00:00",
    });
    const timezoneLessPolicy = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: [
          {
            ...policy.rules[0],
            effectiveFrom: "2026-01-01T00:00:00",
          },
        ],
      },
      request
    );

    expect(timezoneLessRequest).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_request_time",
    });
    expect(timezoneLessPolicy).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_time",
    });
  });

  it("fails closed when an invalid deny rule would otherwise be bypassed by an allow", () => {
    const receipt = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: [
          policy.rules[0],
          {
            ...policy.rules[1],
            subjectRelationships: ["assigned_case"],
            effectiveFrom: "timezone-less-invalid",
          },
        ],
      },
      request
    );

    expect(receipt).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_time",
      matchedRuleId: "deny-self-record",
    });
  });

  it("fails closed on blank or nonpositive policy windows", () => {
    const blankAllow = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: [{ ...policy.rules[0], effectiveFrom: "" }],
      },
      request
    );
    const invertedDeny = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: [
          policy.rules[0],
          {
            ...policy.rules[1],
            subjectRelationships: ["assigned_case"],
            effectiveFrom: "2027-01-01T00:00:00.000Z",
            effectiveTo: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
      request
    );

    expect(blankAllow).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_time",
      matchedRuleId: "allow-assigned-benefit-work",
    });
    expect(invertedDeny).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_time",
      matchedRuleId: "deny-self-record",
    });
  });

  it("rejects calendar-overflow timestamps instead of normalizing them", () => {
    const invalidDate = evaluatePurposeLimitedAccess(policy, {
      ...request,
      requestedAt: "2026-02-30T18:00:00Z",
    });
    const invalidHour = evaluatePurposeLimitedAccess(policy, {
      ...request,
      requestedAt: "2026-08-29T24:00:00Z",
    });

    expect(invalidDate.reasonCode).toBe("invalid_request_time");
    expect(invalidHour.reasonCode).toBe("invalid_request_time");
  });

  it("fails closed on blank required request fields and empty evidence arrays", () => {
    const receipt = evaluatePurposeLimitedAccess(
      {
        policyId: "benefits:unconstrained-test",
        policyVersion: "1.0.0",
        defaultEffect: "deny",
        rules: [
          {
            ruleId: "allow-unconstrained",
            effect: "allow",
            reason: "This broad rule must not authorize a malformed request.",
          },
        ],
      },
      {
        requestKey: "",
        principalId: "",
        principalRoles: [],
        purpose: "",
        subjectRef: "",
        subjectRelationship: "",
        dataCategories: [],
        jurisdiction: "",
        requestedAt: "2026-08-29T18:00:00.000Z",
        sourceRecordRefs: [],
      }
    );

    expect(receipt).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_request",
      matchedRuleId: null,
      principalId: "",
      dataCategories: [],
      sourceRecordRefs: [],
    });
    const { receiptHash, ...receiptWithoutHash } = receipt;
    expect(receiptHash).toBe(semanticHash(receiptWithoutHash));
  });

  it("returns deterministic deny receipts instead of throwing on malformed shapes", () => {
    const malformedRequest = evaluatePurposeLimitedAccess(
      policy,
      {
        ...request,
        principalRoles: null,
        dataCategories: "identity",
        sourceRecordRefs: 7,
      } as unknown as PurposeLimitedAccessRequest
    );
    const malformedPolicy = evaluatePurposeLimitedAccess(
      {
        ...policy,
        rules: null,
      } as unknown as PurposeLimitedAccessPolicy,
      request
    );
    const missingPolicy = evaluatePurposeLimitedAccess(
      null as unknown as PurposeLimitedAccessPolicy,
      request
    );

    expect(malformedRequest).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_request",
    });
    expect(malformedPolicy).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_rule",
      policyId: policy.policyId,
    });
    expect(missingPolicy).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_rule",
      policyId: "",
      policyVersion: "",
    });
  });

  it("rejects blank policy identity before evaluating an allow rule", () => {
    const receipt = evaluatePurposeLimitedAccess(
      { ...policy, policyId: " " },
      request
    );

    expect(receipt).toMatchObject({
      decision: "deny",
      reasonCode: "invalid_policy_rule",
    });
  });
});
