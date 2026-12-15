import { stripQuotedEmailHistory } from "./email-request-matching";
import type { ContextPartitionKey } from "./schemas/partition";
import { and, eq } from "drizzle-orm";
import type { DrizzleDB } from "~/db";
import { claims } from "~/db/schema";
import type { Scope } from "~/types/graph";
import type { TypeId } from "~/types/typeid";

const maximumFacts = 5;

/** Require whole passages so a model cannot drop a qualification such as "no". */
function containsPassage(body: string, excerpt: string): boolean {
  if (excerpt.length > 300 || !/\p{L}/u.test(excerpt)) return false;
  const index = body.indexOf(excerpt);
  if (index < 0) return false;
  const start = body.slice(0, index);
  const end = body.slice(index + excerpt.length);
  // A single line break may wrap a sentence mid-condition.
  if (start.trim() && !/(?:[.!?]\s+|\n[ \t]*\r?\n[ \t]*)$/u.test(start))
    return false;
  if (!end.trim() || /^[ \t]*\r?\n[ \t]*\r?\n/u.test(end)) return true;
  return /[.!?]$/u.test(excerpt)
    ? /^\s/u.test(end)
    : /^[.!?](?:\s|$)/u.test(end);
}

/**
 * The caller holds the source lock. Mail can add evidence to its own Document
 * only. The model selects text but never chooses a target, date or authority.
 */
export async function insertEmailFacts(
  tx: DrizzleDB,
  input: {
    userId: string;
    sourceId: TypeId<"source">;
    linkedNodeId: TypeId<"node">;
    partitionKey: ContextPartitionKey | undefined;
    scope: Scope;
    statedAt: Date;
    content: string;
    excerpts: string[];
  },
): Promise<(typeof claims.$inferSelect)[]> {
  if (!input.excerpts.length) return [];
  const body = stripQuotedEmailHistory(input.content);
  const excerpts = new Set(
    input.excerpts.filter((excerpt) => containsPassage(body, excerpt)),
  );
  if (!excerpts.size) return [];

  // Chunks and retries share one limit. A retracted fact stays retracted.
  const existing = await tx
    .select({ statement: claims.statement })
    .from(claims)
    .where(
      and(
        eq(claims.userId, input.userId),
        eq(claims.sourceId, input.sourceId),
        eq(claims.predicate, "HAS_ATTRIBUTE"),
      ),
    )
    .limit(maximumFacts);
  for (const row of existing) excerpts.delete(row.statement);
  const fresh = [...excerpts].slice(0, maximumFacts - existing.length);
  if (!fresh.length) return [];
  return tx
    .insert(claims)
    .values(
      fresh.map((statement): typeof claims.$inferInsert => ({
        userId: input.userId,
        sourceId: input.sourceId,
        subjectNodeId: input.linkedNodeId,
        partitionKey: input.partitionKey,
        scope: input.scope,
        statedAt: input.statedAt,
        assertedByKind: "document_author",
        predicate: "HAS_ATTRIBUTE",
        statement,
        objectValue: statement,
        description: statement,
      })),
    )
    .returning();
}
