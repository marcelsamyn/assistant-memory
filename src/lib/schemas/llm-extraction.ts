/**
 * Side-effect-free schemas for graph-extraction structured LLM output.
 * Common aliases: subgraph response_format schema, extraction JSON schema.
 */
import { z } from "zod";
import {
  AssertedByKindEnum,
  AttributePredicateEnum,
  ExtractionNodeTypeEnum,
  RelationshipPredicateEnum,
} from "~/types/graph";

// Some structured-output providers reject JSON Schema's date-time format.
// Check the same UTC syntax when parsing the response in Memory.
const utcTimestamp = z.iso.datetime();
const llmTimestamp = z
  .string()
  .refine((value) => utcTimestamp.safeParse(value).success)
  .describe("ISO 8601 UTC timestamp, for example 2027-01-12T10:00:00Z");

const llmEmailRequestEvidenceSchema = z.object({
  kind: z.enum(["direct_request", "user_promise"]),
  supportingSourceRefs: z.array(z.string().min(1)).min(1).max(100),
  lifecycle: z
    .enum(["request", "clarification", "completion", "revision"])
    .nullish(),
  excerpt: z.string().min(1).max(4_000).nullish(),
  relatedRequestId: z.string().min(1).max(200).nullish(),
  relatedSourceId: z.string().min(1).max(200).nullish(),
  matchUncertain: z.boolean().nullish(),
});

const llmNodeSchema = z.object({
  id: z.string().describe("id to reference in claims"),
  type: ExtractionNodeTypeEnum.describe("one of the allowed node types"),
  label: z.string().describe("human-readable name/title"),
  description: z.string().describe("longer text description").nullish(),
});

const llmRelationshipClaimSchema = z.object({
  subjectId: z.string().describe("id of the subject node"),
  objectId: z.string().describe("id of the object node"),
  predicate: RelationshipPredicateEnum.describe(
    "one of the allowed predicates",
  ),
  statement: z.string().describe("short sentence stating the sourced claim"),
  sourceRef: z
    .string()
    .min(1)
    .describe("source reference that supports the claim"),
  assertionKind: AssertedByKindEnum.describe(
    "who asserted this claim (see CRITICAL EXTRACTION RULES)",
  ),
  assertedBySpeakerLabel: z.string().nullish(),
  statedAt: llmTimestamp.nullish(),
  validFrom: llmTimestamp.nullish(),
  validTo: llmTimestamp.nullish(),
});

const llmAttributeClaimSchema = z.object({
  subjectId: z.string().describe("id of the subject node"),
  predicate: AttributePredicateEnum.describe("one of the allowed predicates"),
  objectValue: z.string().describe("scalar value for the attribute claim"),
  statement: z.string().describe("short sentence stating the sourced claim"),
  sourceRef: z
    .string()
    .min(1)
    .describe("source reference that supports the claim"),
  assertionKind: AssertedByKindEnum.describe(
    "who asserted this claim (see CRITICAL EXTRACTION RULES)",
  ),
  assertedBySpeakerLabel: z.string().nullish(),
  statedAt: llmTimestamp.nullish(),
  validFrom: llmTimestamp.nullish(),
  validTo: llmTimestamp.nullish(),
  /** Present only on HAS_TASK_STATUS for an actionable email request. */
  emailRequestEvidence: llmEmailRequestEvidenceSchema.nullish(),
});

const llmAliasSchema = z.object({
  subjectId: z.string().describe("id of the node being aliased"),
  aliasText: z
    .string()
    .min(1)
    .describe("alternate name or spelling for the node"),
});

// Factory (not a shared const) so each call site inlines a fresh copy in the
// generated JSON Schema rather than sharing a `$ref`. The return type is left
// to inference: hand-writing the `z.ZodObject<{…}>` shape couples this to Zod's
// internal generic representation, which changes across major versions.
function createLlmMetricDefinitionSchema() {
  return z.object({
    slug: z.string().describe("lowercase snake_case stable identifier"),
    label: z.string().describe("human display name"),
    description: z.string().describe("one-line meaning used for deduplication"),
    unit: z.string().describe("canonical unit"),
    aggregationHint: z.enum(["avg", "sum", "min", "max"]),
    validRangeMin: z.number().nullish(),
    validRangeMax: z.number().nullish(),
  });
}

const llmMetricEventObservationSchema = z.object({
  metric: createLlmMetricDefinitionSchema(),
  value: z.number(),
  note: z.string().nullish(),
});

const llmMetricStandaloneObservationSchema = z.object({
  metric: createLlmMetricDefinitionSchema(),
  value: z.number(),
  note: z.string().nullish(),
  occurredAt: llmTimestamp,
});

const llmMetricEventSchema = z.object({
  eventKey: z
    .string()
    .describe("stable event key unique within this extraction"),
  label: z.string().min(1).max(200),
  occurredAt: llmTimestamp,
  eventNodeId: z
    .string()
    .min(1)
    .nullish()
    .describe(
      "optional temporary or existing Event node id when claims also reference it",
    ),
  observations: z.array(llmMetricEventObservationSchema),
});

export const llmMetricsSchema = z.object({
  events: z.array(llmMetricEventSchema).nullish(),
  standalone: z.array(llmMetricStandaloneObservationSchema).nullish(),
});

// The top-level collections are `.nullish()`, not required, on purpose. The
// extraction endpoint is an OpenAI-*compatible* provider, not OpenAI strict
// structured outputs, so it does NOT backfill an omitted/empty array to `[]`.
// Models routinely drop a collection they have nothing to emit for — most often
// `aliases`, since most sources introduce no nickname — which otherwise fails
// the entire parse with `expected array, received undefined`. Absent/null
// coerces to `[]` at the read sites in `extractGraph`. The item shapes above
// stay strict so a genuinely malformed entry still surfaces (and the job
// retries) rather than being silently swallowed: lax about an empty collection,
// not about a broken one.
export const llmExtractionSchema = z.object({
  nodes: z.array(llmNodeSchema).nullish(),
  relationshipClaims: z.array(llmRelationshipClaimSchema).nullish(),
  attributeClaims: z.array(llmAttributeClaimSchema).nullish(),
  emailFacts: z
    .array(z.object({ sourceRef: z.string(), excerpt: z.string() }))
    .nullish()
    .describe(
      "Exact passages from direct incoming email only. Otherwise null.",
    ),
  aliases: z.array(llmAliasSchema).nullish(),
  metrics: llmMetricsSchema.nullish(),
});

export type LlmOutputNode = z.infer<typeof llmNodeSchema>;
export type LlmOutputRelationshipClaim = z.infer<
  typeof llmRelationshipClaimSchema
>;
export type LlmOutputAttributeClaim = z.infer<typeof llmAttributeClaimSchema>;
export type LlmOutputAlias = z.infer<typeof llmAliasSchema>;
export type LlmOutputMetrics = z.infer<typeof llmMetricsSchema>;
