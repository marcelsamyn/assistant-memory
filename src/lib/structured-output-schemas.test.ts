import { zodResponseFormat } from "openai/helpers/zod.mjs";
import { describe, expect, it } from "vitest";
import { llmExtractionSchema } from "~/lib/schemas/llm-extraction";
import { validateStructuredOutputJsonSchema } from "~/lib/schemas/structured-output-validation";

describe("structured output JSON schemas", () => {
  it("emits provider-compatible JSON Schema for graph extraction", () => {
    const responseFormat = zodResponseFormat(llmExtractionSchema, "subgraph");
    expect(JSON.stringify(responseFormat.json_schema.schema)).not.toContain(
      '"format":"date-time"',
    );
    expect(() =>
      validateStructuredOutputJsonSchema({
        name: "subgraph",
        schema: responseFormat.json_schema.schema,
      }),
    ).not.toThrow();
  });

  it("catches unsupported date-time formats inside nested alternatives", () => {
    expect(() =>
      validateStructuredOutputJsonSchema({
        name: "subgraph",
        schema: { anyOf: [{ type: "string", format: "date-time" }] },
      }),
    ).toThrow("$.anyOf[0].format");
  });

  it("validates timestamps in the SDK parser even with a plain string on the wire", () => {
    const format = zodResponseFormat(llmExtractionSchema, "subgraph");
    const parse = (occurredAt: string) =>
      format.$parseRaw(
        JSON.stringify({
          metrics: {
            events: [
              { eventKey: "a", label: "Visit", occurredAt, observations: [] },
            ],
          },
        }),
      );
    expect(parse("2027-01-12T10:00:00Z").metrics?.events?.[0]?.occurredAt).toBe(
      "2027-01-12T10:00:00Z",
    );
    for (const invalid of [
      "2027-02-31T12:00:00Z",
      "2027-01-12T10:00:00+02:00",
      "Tuesday",
    ]) {
      expect(() => parse(invalid)).toThrow();
    }
  });
});

describe("llmExtractionSchema leniency", () => {
  const validNode = { id: "temp_person_1", type: "Person", label: "Ada" };

  it("parses a response that omits empty top-level collections", () => {
    // A non-strict provider drops collections it has nothing for — most often
    // `aliases`. This is the exact shape that previously threw
    // `ZodError: expected array, received undefined` at path `aliases`.
    const parsed = llmExtractionSchema.parse({
      nodes: [validNode],
      relationshipClaims: [],
      attributeClaims: [],
    });
    expect(parsed.nodes).toHaveLength(1);
    expect(parsed.aliases ?? []).toEqual([]);
  });

  it("parses when a collection arrives as null", () => {
    const parsed = llmExtractionSchema.parse({
      nodes: null,
      relationshipClaims: null,
      attributeClaims: null,
      aliases: null,
    });
    expect(parsed.nodes ?? []).toEqual([]);
    expect(parsed.aliases ?? []).toEqual([]);
  });

  it("still rejects a structurally malformed item (lax about empty, not broken)", () => {
    expect(() =>
      llmExtractionSchema.parse({
        nodes: [{ id: "temp_1", type: "NotARealNodeType", label: "x" }],
      }),
    ).toThrow();
  });
});
