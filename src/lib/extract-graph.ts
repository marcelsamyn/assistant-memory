import { parseStructuredCompletion } from "./ai";
import { createAlias, normalizeAliasText } from "./alias";
import {
  DEFAULT_TASK_STATUS,
  DEFAULT_TASK_STATUS_KIND,
  defaultTaskStatusStatement,
} from "./claims/default-task-status";
import { applyClaimLifecycle, fetchClaimsByIds } from "./claims/lifecycle";
import {
  assertRelationshipPredicateShape,
  formatRelationshipPredicateGuide,
} from "./claims/predicate-shapes";
import { coerceTaskStatus } from "./claims/task-status";
import {
  generateCommitmentPresentation,
  upsertCommitmentPresentation,
} from "./commitment-presentation";
import { debugGraph } from "./debug-utils";
import {
  loadEmailAttachmentEvidence,
  formatEmailAttachmentEvidence,
  enrichEmailAttachmentEvidence,
} from "./email-attachment-evidence";
import { hasEmailDeadlineEvidence } from "./email-deadline-evidence";
import { insertEmailFacts } from "./email-facts";
import {
  buildCommitmentRequestEvidence,
  EMAIL_EXTRACTION_RULES,
  formatTrustedSourceContext,
  isActionableEmailStatusClaim,
  isAllowedEmailExtractionNode,
  isDirectIncomingEmail,
  isEmailContext,
  isPersonMessageContext,
  readSourceContext,
  resolveTaskStatusProvenance,
} from "./email-request-extraction";
import {
  formatEmailRequestCandidates,
  loadEmailRequestCandidates,
  lockEmailRequestThread,
  resolveEmailRequest,
  type EmailRequestResolution,
} from "./email-request-matching";
import {
  generateAndInsertNodeEmbeddings,
  generateAndInsertClaimEmbeddings,
} from "./embeddings-util";
import { formatNodesForPrompt } from "./formatting";
import { findSimilarNodes, findOneHopNodes, findNodesByType } from "./graph";
import { resolveIdentity } from "./identity-resolution";
import { getSourceIngestionOperation } from "./ingestion/source-processing";
import { normalizeLabel } from "./label";
import { recordMetricObservations } from "./metrics/observations";
import {
  assertSourcePartition,
  withSourceWriteFence,
} from "./partition-access";
import {
  getCandidateCommitments,
  getOpenCommitments,
} from "./query/open-commitments";
import { safeToISOString } from "./safe-date";
import {
  llmExtractionSchema,
  type LlmOutputAlias,
  type LlmOutputAttributeClaim,
  type LlmOutputMetrics,
  type LlmOutputNode,
  type LlmOutputRelationshipClaim,
} from "./schemas/llm-extraction";
import { type OpenCommitment } from "./schemas/open-commitments";
import type { ContextPartitionKey } from "./schemas/partition";
import type { SourceContext } from "./schemas/source-context";
import { TemporaryIdMapper } from "./temporary-id-mapper";
import { and, eq, inArray } from "drizzle-orm";
import { zodResponseFormat } from "openai/helpers/zod.mjs";
import { type DrizzleDB } from "~/db";
import { claims, nodeMetadata, nodes, sourceLinks, sources } from "~/db/schema";
import {
  AssertedByKind,
  AttributePredicateEnum,
  type NodeType,
  Scope,
  SourceType,
} from "~/types/graph";
import { type TypeId } from "~/types/typeid";
import { useDatabase } from "~/utils/db";
import { MODEL_MAX_OUTPUT_TOKENS, modelForTask } from "~/utils/models";
import { shouldSkipJobEnqueue } from "~/utils/test-overrides";

type SourceRef = {
  externalId: string;
  sourceId: TypeId<"source">;
  statedAt?: Date | undefined;
};

interface NodeForLLMPrompt {
  id: string;
  type: NodeType;
  label: string | null;
  timestamp: string;
  description?: string | null;
  tempId: string;
}

interface ProcessedNode {
  id: TypeId<"node">;
  label: string;
  description: string | undefined;
  nodeType: NodeType;
}

interface SimilarNodeForPrompt {
  id: TypeId<"node">;
  type: NodeType;
  label: string | null;
  description: string | null;
  timestamp: string;
}

/**
 * Resolved speaker entry passed in by transcript ingestion. Maps a raw
 * speaker label (as it appears in the transcript and on each child source's
 * metadata) to the Person nodeId it resolves to plus whether that node is
 * the user-self. The presence of a non-empty map switches the extraction
 * prompt and `_resolveAssertedByKind` into transcript mode.
 */
export interface SpeakerMapEntry {
  nodeId: TypeId<"node">;
  isUserSelf: boolean;
}

export type ExtractGraphSpeakerMap = Map<string, SpeakerMapEntry>;

interface ExtractGraphParams {
  userId: string;
  sourceType: SourceType;
  sourceId: TypeId<"source">;
  expectedSourceVersion?: number;
  statedAt: Date;
  linkedNodeId: TypeId<"node">;
  sourceRefs?: SourceRef[];
  content: string;
  speakerMap?: ExtractGraphSpeakerMap;
  /**
   * When true (default), source-scoped claims are deleted at the top of the
   * call so this run fully replaces prior facts from the same source. Pass
   * `false` for chunk 2..N of a multi-chunk ingestion where chunk 1 already
   * performed the replacement.
   */
  replaceClaimsForSources?: boolean;
  /**
   * Optional preamble injected verbatim above the `<sourceType>` block in the
   * prompt. Used by chunked ingestion to tell the model "this is one section
   * of a larger document."
   */
  contentNote?: string;
  /**
   * Optional "who the user is" note (primary name + aliases) injected into the
   * trailing user message so the model emits the user's most specific label
   * and never conflates a same-named other person with the user. Used by
   * document and conversation ingestion (transcripts use the speaker map
   * instead). Cache-safe: lives in the dynamic user message, not the system
   * prompt.
   */
  userIdentityNote?: string;
  /**
   * The flagged user-self Person node, for sources where the user's own
   * messages are marked by the host (conversation `role="user"` turns). The
   * model gets this id for every claim about the user, including
   * `ASSIGNED_TO` on the user's own tasks, so it never has to name the user
   * and let identity resolution pick a same-named Person.
   */
  userSelfNodeId?: TypeId<"node">;
  /**
   * Debug hook fired exactly once after the LLM call returns, before
   * dedup/identity-resolution runs. Receives the exact prompt sent and the
   * parsed response. Errors thrown by the hook are logged and swallowed so
   * debug instrumentation can never break ingestion.
   */
  onLlmIO?: (info: {
    prompt: string;
    response: unknown;
  }) => Promise<void> | void;
}

// --- Main extractGraph function ---
export async function extractGraph({
  userId,
  sourceType,
  sourceId,
  expectedSourceVersion,
  statedAt,
  linkedNodeId,
  sourceRefs = [],
  content,
  speakerMap,
  replaceClaimsForSources = true,
  contentNote,
  userIdentityNote,
  userSelfNodeId,
  onLlmIO,
}: ExtractGraphParams) {
  const db = await useDatabase();
  const parentSource = await _fetchSourceContext(db, userId, sourceId);
  const sourceContext = readSourceContext(parentSource.metadata);
  const emailContext = isPersonMessageContext(sourceContext)
    ? sourceContext
    : null;
  const partitionKey = parentSource.partitionKey ?? undefined;
  await assertSourcePartition({
    db,
    userId,
    sourceId,
    partitionKey,
    ...(expectedSourceVersion !== undefined ? { expectedSourceVersion } : {}),
  });
  const attachments =
    emailContext === null || !isEmailContext(emailContext)
      ? []
      : await loadEmailAttachmentEvidence({
          db,
          userId,
          sourceId,
          partitionKey,
          context: emailContext,
        });
  const resolvedSourceRefs: SourceRef[] = [
    ...(sourceRefs.length > 0
      ? sourceRefs
      : [{ externalId: sourceId, sourceId, statedAt }]),
    ...attachments
      .filter(
        (attachment) =>
          !sourceRefs.some((ref) => ref.sourceId === attachment.sourceId),
      )
      .map((attachment) => ({
        externalId: attachment.sourceId,
        sourceId: attachment.sourceId,
      })),
  ];
  const sourceRefMap = new Map(
    resolvedSourceRefs.map((sourceRef) => [sourceRef.externalId, sourceRef]),
  );
  const sourceWriteFences = await _fetchSourceWriteFences(db, userId, [
    sourceId,
    ...resolvedSourceRefs.map((sourceRef) => sourceRef.sourceId),
  ]);
  for (const attachment of attachments) {
    const fence = sourceWriteFences.find(
      (value) => value.sourceId === attachment.sourceId,
    );
    if (fence) fence.expectedSourceVersion = attachment.expectedSourceVersion;
  }
  if (expectedSourceVersion !== undefined) {
    const rootFence = sourceWriteFences.find(
      (fence) => fence.sourceId === sourceId,
    );
    if (rootFence) rootFence.expectedSourceVersion = expectedSourceVersion;
  }
  const sourceRefsForPrompt = resolvedSourceRefs
    .map(
      (sourceRef) =>
        `- sourceRef: ${sourceRef.externalId}${sourceRef.statedAt ? `; statedAt: ${safeToISOString(sourceRef.statedAt)}` : ""}`,
    )
    .join("\n");

  const [
    embeddingSimilar,
    oneHopNeighbors,
    allPersonNodes,
    openCommitments,
    candidateCommitments,
    emailRequestCandidates,
  ] = await Promise.all([
    findSimilarNodes({
      userId,
      text: content,
      limit: 50,
      minimumSimilarity: 0.3,
      ...(partitionKey !== undefined ? { partitionKey } : {}),
    }),
    findOneHopNodes(db, userId, [linkedNodeId], {
      ...(partitionKey !== undefined ? { partitionKey } : {}),
    }),
    findNodesByType(userId, "Person", 200, partitionKey),
    getOpenCommitments({
      userId,
      ...(partitionKey !== undefined ? { partitionKey } : {}),
    }),
    getCandidateCommitments({
      userId,
      ...(partitionKey !== undefined ? { partitionKey } : {}),
    }),
    emailContext === null
      ? Promise.resolve([])
      : loadEmailRequestCandidates(db, userId, partitionKey, emailContext),
  ]);

  const cappedOpenCommitments = openCommitments.slice(0, 20);
  const cappedCandidateCommitments = candidateCommitments.slice(0, 20);

  // Deduplicate by node ID: open commitments first (so the LLM sees them),
  // then person nodes (most duplicated type), then embedding results, then
  // one-hop neighbors.
  const seenIds = new Set<TypeId<"node">>();
  // The user's node has its own prompt section. Listed again as an anonymous
  // existing Person, it could be picked for someone else.
  if (userSelfNodeId) seenIds.add(userSelfNodeId);
  const similarNodesForProcessing: SimilarNodeForPrompt[] = [];

  for (const commitment of [
    ...cappedOpenCommitments,
    ...cappedCandidateCommitments,
  ]) {
    if (seenIds.has(commitment.taskId)) continue;
    seenIds.add(commitment.taskId);
    similarNodesForProcessing.push({
      id: commitment.taskId,
      type: "Task",
      label: commitment.label,
      description: null,
      timestamp: safeToISOString(commitment.statedAt),
    });
  }

  for (const node of [
    ...allPersonNodes,
    ...embeddingSimilar,
    ...oneHopNeighbors,
  ]) {
    if (seenIds.has(node.id)) continue;
    seenIds.add(node.id);
    similarNodesForProcessing.push({
      id: node.id,
      type: node.type,
      label: node.label,
      description: node.description,
      timestamp: safeToISOString(node.timestamp),
    });
  }

  // Cap to keep the prompt manageable
  const cappedNodes = similarNodesForProcessing.slice(0, 150);

  const { nodesForPromptFormatting, idMap, nodeLabels } =
    _prepareInitialNodeMappings(cappedNodes);

  // Register every resolved speaker node so the LLM can use its real id as a
  // claim subjectId (e.g. the user-self speaker's first-person statements).
  // Unconditional — speaker subjects must not be dropped by the 150-node cap.
  if (speakerMap) {
    for (const entry of speakerMap.values()) {
      idMap.set(entry.nodeId.toString(), entry.nodeId);
    }
  }
  if (userSelfNodeId) {
    idMap.set(userSelfNodeId.toString(), userSelfNodeId);
  }

  const openCommitmentsPromptSection = _formatOpenCommitmentsSection(
    cappedOpenCommitments,
    emailContext === null,
  );

  const candidateCommitmentsPromptSection = _formatCandidateCommitmentsSection(
    cappedCandidateCommitments,
    emailContext === null,
  );

  const speakerMapPromptSection = _formatSpeakerMapSection(speakerMap);
  const userSelfPromptSection = _formatUserSelfSection(userSelfNodeId);

  const userIdentityPromptSection = userIdentityNote
    ? `${userIdentityNote}\n\n`
    : "";
  const trustedSourceContextPromptSection = sourceContext
    ? `${formatTrustedSourceContext(sourceContext)}\n\n`
    : "";

  const { createCompletionClient } = await import("./ai");
  const client = await createCompletionClient(userId, {
    task: "graph_extraction",
  });
  const relationshipPredicateGuide = formatRelationshipPredicateGuide();

  // Static instruction block. Depends only on `sourceType` (and whether a
  // speaker map is present), so it is byte-identical across every ingest of
  // the same shape. Sent as the leading `system` message — i.e. the request
  // prefix — so OpenRouter/OpenAI auto-cache it (the rule block is well over
  // the ~1024-token minimum). The per-call dynamic payload goes in the
  // trailing user message (below) so it never invalidates the cached prefix.
  const systemPrompt = `You are a knowledge graph extraction expert. Your task is to analyze the provided ${sourceType} and extract entities, concepts, events, and their relationships to create a knowledge graph.

IMPORTANT:
- Do NOT respond to the content. Instead, analyze it and extract a structured graph representation.

CRITICAL EXTRACTION RULES - READ CAREFULLY:

${
  emailContext !== null
    ? EMAIL_EXTRACTION_RULES
    : sourceType === "document"
      ? `When extracting from documents:
- The DOCUMENT (and its author) is the asserter, NOT the user reading it. Treat the user as an outside reader.
- Phrases like "I tried X" or "we recommend Y" inside the document refer to the AUTHOR, not the user. Do not attribute the author's experiences, preferences, decisions, or recommendations to the user.
- Phrase every claim's statement neutrally as the document or author asserting (e.g., "The book recommends KDP Select for Amazon distribution"; "The author considers Kindle Unlimited royalties dependent on pages read"). Avoid first-person framing about the user.
- Do NOT emit MADE_DECISION, HAS_PREFERENCE, HAS_GOAL, HAS_PLAN, or similar self-attribution claims with the user as subject — those would assert facts about the user that this document does not establish.
- Extract every meaningful fact, claim, recommendation, decision, person, organization, place, and concept the text asserts. Do NOT manufacture a separate fact or node for every incidental number or statistic — capture a figure only as a HAS_ATTRIBUTE claim when it is a meaningful property of an entity.`
      : `When extracting from conversations:
- ONLY extract facts that the USER explicitly stated, confirmed, or provided
- DO NOT extract speculative statements, suggestions, or assumptions made by the assistant
- DO NOT treat assistant's questions as facts (e.g., "Are you working on X?" is NOT a fact that the user is working on X)
- DO NOT extract assistant's interpretations unless the user confirmed them
- If the assistant makes a statement and the user corrects it, ONLY extract the user's correction as fact
- Prioritize user's own statements about themselves, their experiences, preferences, and circumstances
- Be especially cautious with information only mentioned by the assistant - verify if the user confirmed it`
}

EVERY claim (relationship and attribute) MUST include an "assertionKind" field. Use:
${
  emailContext !== null
    ? `- Use "assistant_inferred" for every HAS_TASK_STATUS and DUE_ON claim from email. Passive email evidence cannot confirm that the user accepted a task.
- Never use "user" or "user_confirmed" for an email-derived claim.`
    : sourceType === "document"
      ? `- "document_author" — for ALL claims extracted from this document. The document text is the asserter.`
      : speakerMap && speakerMap.size > 0
        ? `- "user" — the user-self speaker (see "Speakers in this transcript") asserted this fact.
- "user_confirmed" — the user-self speaker explicitly agreed with another speaker's statement.
- "participant" — another (non-user-self) speaker asserted this fact. Set "assertedBySpeakerLabel" to the EXACT label from the speaker list.
- "assistant_inferred" — only if you must extract something that no speaker actually said.
- For EVERY claim, also set "assertedBySpeakerLabel" to the speaker who said it, using the labels exactly as listed in "Speakers in this transcript". Unrecognized labels will cause the claim to be dropped.`
        : `- "user" — the user explicitly stated this fact themselves (default for user-stated content).
- "user_confirmed" — the assistant said something and the user explicitly agreed (e.g., user replied "yes", "right", "exactly", "correct").
- "assistant_inferred" — used ONLY if you decide to extract something that the assistant said and the user did NOT confirm. Prefer to NOT extract these at all; if you must, mark them with this kind so they are demoted later.
- NEVER use "user" for an assistant-only statement.
- Do NOT emit "participant" — multi-party transcript ingestion is not yet supported.
- A brand-new Task node is always recorded as tentative no matter what assertionKind you give its status claim. To CONFIRM a task instead, the source must let you target an EXISTING task node with assertionKind "user" (see "CURRENT OPEN TASKS" / "CANDIDATE TASKS").`
}

Few-shot examples:
${
  emailContext !== null
    ? `- Incoming current message to the authenticated user's To address: "Kun je het herziene document bekijken en antwoorden?" → create Task "Review and reply to the revised document", HAS_TASK_STATUS "pending", assertionKind "assistant_inferred", emailRequestEvidence.kind "direct_request".
- Outgoing current message written by the authenticated user: "Ik stuur de cijfers morgen." → create Task "Send the figures", HAS_TASK_STATUS "pending", assertionKind "assistant_inferred", emailRequestEvidence.kind "user_promise".
- A message where the authenticated user appears only in CC and the current text assigns work to another named recipient → do not create a Task for the authenticated user.
- Incoming reservation: "Your stay in Rome is confirmed for April 3–6, 2027. Free cancellation until March 25, 2027." → two exact emailFacts excerpts with the current sourceRef, no Task.
- Newsletter advice, an auto-reply, or a completed request present only in quoted history → no Task or emailFacts.`
    : sourceType === "document"
      ? `- "The Eiffel Tower is located in Paris." → (Eiffel Tower, LOCATED_IN, Paris), assertionKind "document_author".
- "Maya is VP of Product at Orchard Labs, which she co-founded in 2019." → (Maya Lindqvist, WORKS_AT, Orchard Labs) and (Maya Lindqvist, FOUNDED, Orchard Labs). Do NOT create a node for "2019"; put the year in the claim statement.
- "Orchard is based in Stockholm and uses a billing system built on the Stripe API." → (Orchard Labs, LOCATED_IN, Stockholm) and (Orchard Labs, USES, Stripe API).
- "The Starter tier costs €49/month." → do NOT create a "€49" node; if the figure matters use (Starter tier, HAS_ATTRIBUTE, "€49/month"). Use RELATED_TO only when no specific predicate fits.`
      : speakerMap && speakerMap.size > 0
        ? `- Speaker "Alice" (user-self) says "I live in Lisbon." → create the (Alice, LOCATED_IN, Lisbon) claim with subjectId set to Alice's nodeId from "Speakers in this transcript" (do NOT mint a new "Alice" node), assertionKind: "user", assertedBySpeakerLabel: "Alice".
- Speaker "Bob" (non user-self) says "I'll send the PR tomorrow." → assertionKind: "participant", assertedBySpeakerLabel: "Bob".
- Speaker "Bob" says "You're moving to Paris next month." Speaker "Alice" (user-self) replies "Yeah." → for the (Alice, LOCATED_IN, Paris) claim use assertionKind: "user_confirmed", assertedBySpeakerLabel: "Alice".`
        : `- User says "I started working at Acme last week." → assertionKind: "user".
- Assistant: "So you live in Paris now?" User: "Yes." → assertionKind: "user_confirmed" for the (user, LOCATED_IN, Paris) claim (if extracted).
- Assistant: "It sounds like you might be a software engineer." User does not respond. → do NOT extract. If you must, assertionKind: "assistant_inferred".`
}

${
  emailContext !== null
    ? `Extract the people and organizations needed to identify an actionable email request. Extract a Task only under the email rules above.`
    : sourceType === "document"
      ? `Extract, for example, the following elements:
1. People mentioned in the text (real or fictional)
2. Locations the text discusses or references
3. Organizations the text mentions, including companies, institutions, clients, schools, nonprofits, teams, clubs, communities, and named informal groups
4. Events the text describes or analyzes
5. Objects, products, services, or items the text references
6. Concepts, theories, frameworks, or ideas the text explores
7. Other media the text cites (books, articles, studies, podcasts, etc.)
8. Temporal references the text provides (dates, periods, deadlines)
9. Recommendations, decisions, best practices, and warnings the text states
10. Facts the text states about people, organizations, or other entities`
      : `Extract, for example, the following elements:
1. People mentioned by the user (real or fictional)
2. Organizations the user mentioned, including companies, institutions, clients, schools, nonprofits, teams, clubs, communities, and named informal groups
3. Locations the user discussed or mentioned
4. Events that the user stated occurred or experienced
5. Objects or items the user mentioned as significant
6. Emotions the user expressed or discussed
7. Concepts or ideas the user explored or mentioned
8. Media the user mentioned (books, movies, articles, etc.)
9. Temporal references the user provided (dates, times, periods)
10. The user's preferences, goals, projects, and plans
11. Facts the user stated about other people or entities`
}

For each element, create a node with:
- A unique temporary ID (format: "temp_[type]_[number]", e.g., "temp_person_1") if it's a NEW node.
- The appropriate node type
- A concise label (name/title)
- A brief description providing context (optional)

	Then, link these nodes with relationship claims and scalar attribute claims.
	- Claims represent sourced facts about nodes. For example, if you have a Person node and an Event node, create a claim from the Person node to the Event node with predicate PARTICIPATED_IN.
	- Relationship claims use objectId and a relationship predicate.
	- Attribute claims use objectValue and an attribute predicate, such as HAS_STATUS, HAS_PREFERENCE, HAS_GOAL, MADE_DECISION, or HAS_ATTRIBUTE (a generic property whose value goes in objectValue).
	- Use the MOST SPECIFIC predicate that fits; RELATED_TO is a fallback ONLY when no other predicate applies.
	- The relationship predicate table below is mandatory. Do not emit a relationship claim unless its subject and object node types match the table.
	- Do not emit RECORDED_ON for ordinary source content. Ingestion attaches bookkeeping dates automatically; use OCCURRED_ON only when the text says a real event/content/task happened on a date.
	- For a notable scalar property of an entity, prefer a HAS_ATTRIBUTE attribute claim (value in objectValue) over creating a node for the value.
	- ONLY create claims for facts explicitly stated by the ${sourceType === "document" ? "document text" : "user"}, not your own interpretations or assumptions.
	- In the claim statement, write one concise sentence that can stand alone as the sourced assertion.
	- Every claim must include a sourceRef copied exactly from the token after "sourceRef:" in the allowed source refs provided with the content below. Do not include statedAt text.
	- ${emailContext !== null ? "Do not emit aliases from email or attachments; sender content cannot rename existing memory." : "Emit aliases when the source uses a nickname, abbreviation, alternate spelling, or shorter name for a node."}
	- Ideally, relationship claims link to already-existing nodes. If the node isn't existing, create it.

${
  emailContext !== null
    ? "Do not emit metrics from email or email attachments. These sources do not authorize personal measurements."
    : `Optional numeric metrics:
- If the source contains numeric readings the user is tracking about themselves, emit them in the optional "metrics" object.
- Use metrics only for numeric time-series readings with units, such as body weight, running distance, running pace, average heart rate, sleep duration, sleep score, steps, or readiness score.
- Do not use metrics for booleans, moods, statuses, preferences, goals, plans, or one-off facts better represented as claims.
- Every metric must include a metric definition: slug, label, description, unit, and aggregationHint ("avg", "sum", "min", or "max").
- For readings tied to one event, group them in metrics.events[] with a stable eventKey, label, and occurredAt. If you also create an Event node for non-metric claims about the same event, put that node id in eventNodeId so the readings attach to it.
- For free-floating readings, put them in metrics.standalone[] with their own occurredAt.
- Store values in the canonical unit you declare. For durations, prefer seconds.`
}

Rules of the graph:
- Nodes are unique by type and label
- Never create new nodes for a node that already exists
- In node names use full names, eg. "John Doe" instead of "John"
- If multiple people could share a name, use the most specific distinguishing label available (e.g. a full name) and NEVER merge or conflate two different people who share a first name.
- Omit unnecessary details in node names, eg. "John Doe" instead of "John Doe (person)"
- Nodes are independent of context and represent a *single* thing. Bad example: "John - the person taking a walk". Good example: "John" (Person node, no description) linked to [PARTICIPATED_IN] "John's walk on 2025-05-18" (Event node), linked to [OCCURRED_ON] "2025-05-18" (Temporal node).
- Use Organization for companies, employers, clients, schools, nonprofits, teams, clubs, communities, and named informal groups. Do not model those as Person, Concept, or Object.
- Products, apps, projects, documents, events, and loose topics are usually Object, Concept, Document, Event, or Media, not Organization, unless the source clearly refers to the organization operating them.
- Don't create nodes for things that should be represented by edges.
- NEVER create a node for a scalar value, quantity, duration, money amount, percentage, count, or date range (e.g. "47 days", "€49", "38 employees", "six months"). Put it in the claim statement, or in a HAS_ATTRIBUTE attribute claim's objectValue when the value is worth keeping. Nodes are only for entities you can refer to again: people, organizations, places, products/works, events, media, and genuine concepts.
- Temporal nodes are ONLY for specific calendar points (a day or date the content anchors to), never durations or periods ("six months", "two weeks").
- Avoid redundant or duplicate information - if a fact is already represented, don't create another node or edge for it

	Then create relationshipClaims and attributeClaims to represent the facts using the appropriate predicates.

${relationshipPredicateGuide}

${
  emailContext !== null
    ? `Keep requests and promises tentative. Put applicable terms and reservations in emailFacts even when there is no request. Cite the exact supporting source.`
    : sourceType === "document"
      ? `For documents, exhaustively extract every concrete fact, claim, person, organization, place, concept, decision, and recommendation the text asserts. Do not summarize. Accuracy still matters — only extract what the text actually says — but completeness is the goal.`
      : `Focus on extracting the most significant and meaningful information that the USER provided. Quality and accuracy are more important than quantity.`
}`;

  // Dynamic payload: existing-node context, commitments, speaker map, source
  // refs and the source content itself — varies every call, so it follows the
  // cached static prefix above as the trailing user message.
  const userPrompt = `${
    nodesForPromptFormatting.length > 0
      ? `- Do NOT extract anything from the context—only from the ${sourceType} given at the end. The context is only provided to help you understand the ${sourceType} better.
	- I've provided some existing nodes that may be relevant to this ${sourceType}. If any of these nodes match entities in the ${sourceType}, use their 'tempId' (e.g., existing_person_1) in your 'nodes' or 'relationshipClaims' if you refer to them. DO NOT create new nodes for these if they match.

<context>
${formatNodesForPrompt(nodesForPromptFormatting)}
</context>
`
      : ""
  }
${openCommitmentsPromptSection}

${candidateCommitmentsPromptSection}

${formatEmailRequestCandidates(emailRequestCandidates)}

${speakerMapPromptSection}

${userSelfPromptSection}${userIdentityPromptSection}${trustedSourceContextPromptSection}Extract the graph from the following ${sourceType}:

Allowed source refs:
${sourceRefsForPrompt}
${contentNote ? `\n${contentNote}\n` : ""}
<${sourceType}>
${content}
</${sourceType}>${formatEmailAttachmentEvidence(attachments)}`;

  const completion = await parseStructuredCompletion(
    client,
    {
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      model: modelForTask("graph_extraction"),
      max_tokens: MODEL_MAX_OUTPUT_TOKENS,
      response_format: zodResponseFormat(llmExtractionSchema, "subgraph"),
    },
    { task: "graph_extraction", userId },
  );

  const parsedLlmOutput = completion.choices[0]?.message.parsed;
  if (!parsedLlmOutput) {
    throw new Error("Failed to parse LLM response");
  }

  if (onLlmIO) {
    try {
      await onLlmIO({
        prompt: `${systemPrompt}\n\n${userPrompt}`,
        response: parsedLlmOutput,
      });
    } catch (hookError) {
      console.error("extract-graph: onLlmIO hook threw", hookError);
    }
  }

  // `?? []`: the extraction provider isn't strict structured output, so any of
  // these collections may be omitted/null when the model has nothing to emit
  // (see llmExtractionSchema). Treat a missing collection as empty.
  const parsedAttributeClaims = _deduplicateLlmAttributeClaims(
    parsedLlmOutput.attributeClaims ?? [],
  );
  const actionableEmailTaskIds = new Set(
    emailContext === null
      ? []
      : parsedAttributeClaims
          .filter((claim) => isActionableEmailStatusClaim(emailContext, claim))
          .filter((claim) => claim.predicate === "HAS_TASK_STATUS")
          .map((claim) => claim.subjectId),
  );
  const parsedRelationshipClaims = _deduplicateLlmClaims(
    parsedLlmOutput.relationshipClaims ?? [],
  );
  const uniqueParsedLlmClaims =
    emailContext === null
      ? parsedRelationshipClaims
      : parsedRelationshipClaims.filter(
          (claim) =>
            claim.predicate === "DUE_ON" &&
            actionableEmailTaskIds.has(claim.subjectId),
        );
  const emailReferencedNodeIds = new Set(
    uniqueParsedLlmClaims.flatMap((claim) => [claim.subjectId, claim.objectId]),
  );
  const uniqueParsedLlmNodes = _deduplicateLlmNodes(
    parsedLlmOutput.nodes ?? [],
  ).filter(
    (node) =>
      emailContext === null ||
      isAllowedEmailExtractionNode({
        node,
        actionableTaskIds: actionableEmailTaskIds,
        referencedNodeIds: emailReferencedNodeIds,
      }),
  );
  const uniqueParsedLlmAttributeClaims = parsedAttributeClaims.filter(
    (claim) =>
      emailContext === null ||
      isActionableEmailStatusClaim(emailContext, claim),
  );

  const parentSourceScope = parentSource.scope;
  const lifecycleStartedAt = new Date();
  const {
    detailsOfNewlyCreatedNodes,
    deletedClaimRecords,
    insertedClaimRecords,
    synthesizedStatusRecords,
  } = await withSourceWriteFence(
    db,
    {
      userId,
      sources: sourceWriteFences,
      ...(emailContext === null
        ? {}
        : {
            beforeSourceLocks: (tx) =>
              lockEmailRequestThread(
                tx,
                userId,
                partitionKey,
                emailContext,
                sourceId,
              ),
          }),
    },
    async (tx) => {
      const emailResolutions = new Map<
        LlmOutputAttributeClaim,
        EmailRequestResolution
      >();
      if (emailContext !== null) {
        const [candidates, operation] = await Promise.all([
          loadEmailRequestCandidates(tx, userId, partitionKey, emailContext),
          getSourceIngestionOperation({
            db: tx,
            userId,
            sourceId,
            ...(partitionKey === undefined ? {} : { partitionKey }),
          }),
        ]);
        const requestIds = new Set<string>();
        for (const claim of uniqueParsedLlmAttributeClaims) {
          if (sourceRefMap.get(claim.sourceRef)?.sourceId !== sourceId)
            continue;
          await enrichEmailAttachmentEvidence({
            db: tx,
            userId,
            sourceId,
            content,
            claim,
            label: uniqueParsedLlmNodes.find(
              (node) => node.id === claim.subjectId && node.type === "Task",
            )?.label,
            candidates,
            attachments,
          });
          const resolution = resolveEmailRequest({
            context: emailContext,
            claim,
            content,
            sourceId,
            candidates,
            sourceIdsByRef: new Map(
              resolvedSourceRefs.map((ref) => [ref.externalId, ref.sourceId]),
            ),
            ...(operation ? { sourceOperationId: operation.operationId } : {}),
          });
          if (
            resolution === null ||
            requestIds.has(resolution.evidence.requestId)
          )
            continue;
          requestIds.add(resolution.evidence.requestId);
          emailResolutions.set(claim, resolution);
          if (resolution.taskId) idMap.set(claim.subjectId, resolution.taskId);
          else idMap.delete(claim.subjectId);
        }
      }
      const acceptedAttributes =
        emailContext === null
          ? uniqueParsedLlmAttributeClaims
          : uniqueParsedLlmAttributeClaims.filter((claim) =>
              emailResolutions.has(claim),
            );
      const hasGroundedDeadline = (
        claim: LlmOutputRelationshipClaim,
      ): boolean => {
        if (sourceRefMap.get(claim.sourceRef)?.sourceId !== sourceId)
          return false;
        const target = uniqueParsedLlmNodes.find(
          (node) => node.id === claim.objectId,
        );
        const existingTargetId = idMap.get(claim.objectId);
        const dateLabel =
          existingTargetId !== undefined
            ? nodeLabels.get(existingTargetId)
            : target?.type === "Temporal"
              ? target.label
              : undefined;
        return [...emailResolutions].some(
          ([status, resolution]) =>
            status.subjectId === claim.subjectId &&
            hasEmailDeadlineEvidence({
              dateLabel,
              statement: claim.statement,
              requestExcerpt: resolution.evidence.emailThread?.excerpt,
            }),
        );
      };
      const acceptedRelationships =
        emailContext === null
          ? uniqueParsedLlmClaims
          : uniqueParsedLlmClaims.filter(hasGroundedDeadline);
      const acceptedNodeIds = new Set([
        ...acceptedAttributes.map((claim) => claim.subjectId),
        ...acceptedRelationships.flatMap((claim) => [
          claim.subjectId,
          claim.objectId,
        ]),
      ]);
      const details = await _processAndInsertNewNodes(
        tx,
        userId,
        parentSourceScope,
        partitionKey,
        emailContext === null
          ? uniqueParsedLlmNodes
          : uniqueParsedLlmNodes.filter((node) => acceptedNodeIds.has(node.id)),
        idMap,
        nodeLabels,
        emailContext !== null,
      );
      if (details.length > 0) {
        await tx
          .insert(sourceLinks)
          .values(details.map((newNode) => ({ sourceId, nodeId: newNode.id })))
          .onConflictDoNothing();
      }
      // Email evidence is an append-only lifecycle history. Source replacement
      // would erase prior completion or a dismissal during a duplicate retry.
      const deleted =
        replaceClaimsForSources && emailContext === null
          ? await _deleteExistingClaimsForSources(
              tx,
              userId,
              resolvedSourceRefs.map((sourceRef) => sourceRef.sourceId),
            )
          : [];
      const newTaskNodeIds = new Set(
        details
          .filter((node) => node.nodeType === "Task")
          .map((node) => node.id),
      );
      const inserted = await _processAndInsertLlmClaims(
        tx,
        userId,
        statedAt,
        emailContext === null
          ? acceptedRelationships
          : acceptedRelationships.filter(hasGroundedDeadline),
        acceptedAttributes,
        idMap,
        sourceRefMap,
        sourceType,
        speakerMap,
        newTaskNodeIds,
        partitionKey,
        emailContext,
        emailResolutions,
      );
      if (
        sourceType === "document" &&
        emailContext &&
        isDirectIncomingEmail(emailContext)
      ) {
        const facts = await insertEmailFacts(tx, {
          userId,
          sourceId,
          linkedNodeId,
          partitionKey,
          scope: parentSourceScope,
          statedAt: emailContext.authoredAt
            ? new Date(emailContext.authoredAt)
            : statedAt,
          content,
          excerpts: (parsedLlmOutput.emailFacts ?? [])
            .filter(
              (fact) => sourceRefMap.get(fact.sourceRef)?.sourceId === sourceId,
            )
            .map((fact) => fact.excerpt),
        });
        inserted.push(...facts);
      }
      const synthesized = await _synthesizeMissingTaskStatuses(
        tx,
        userId,
        details,
        inserted,
        sourceId,
        parentSourceScope,
        statedAt,
        partitionKey,
      );
      if (emailContext !== null) await applyClaimLifecycle(tx, inserted);
      return {
        detailsOfNewlyCreatedNodes: details,
        deletedClaimRecords: deleted,
        insertedClaimRecords: inserted,
        synthesizedStatusRecords: synthesized,
      };
    },
  );

  // Invariant repair: a Task the extractor minted without a usable
  // HAS_TASK_STATUS (the LLM omitted the status claim, or emitted an
  // off-vocabulary value that `coerceTaskStatus` dropped above) would be a
  // statusless node — invisible to every commitment surface. Synthesize a
  // default candidate-band status for those so they surface as candidates
  // instead of vanishing. See src/lib/claims/default-task-status.ts.
  const allInsertedClaimRecords =
    synthesizedStatusRecords.length > 0
      ? [...insertedClaimRecords, ...synthesizedStatusRecords]
      : insertedClaimRecords;

  // Mail can support tentative tasks and quoted facts about its own document.
  // Neither aliases nor measurements may change existing personal memory.
  if (emailContext === null) {
    await withSourceWriteFence(
      db,
      { userId, sources: sourceWriteFences },
      (tx) =>
        _processAndInsertLlmAliases(
          tx,
          userId,
          _deduplicateLlmAliases(parsedLlmOutput.aliases ?? []),
          idMap,
        ),
    );
    await withSourceWriteFence(
      db,
      { userId, sources: sourceWriteFences },
      (tx) =>
        _processAndRecordLlmMetrics({
          db: tx,
          userId,
          ...(partitionKey !== undefined ? { partitionKey } : {}),
          sourceId,
          metrics: parsedLlmOutput.metrics,
          idMap,
        }),
    );
  }

  // Capture timestamp BEFORE lifecycle so the invalidation hook can detect
  // any claim that transitioned out of `active` during this run.
  if (emailContext === null)
    await applyClaimLifecycle(db, [
      ...deletedClaimRecords,
      ...allInsertedClaimRecords,
    ]);
  // Guarded so a standalone extraction probe never loads `./queues` (which
  // starts a BullMQ worker on import); the regression harness and production
  // leave the seam off, preserving the enqueue.
  if (!shouldSkipJobEnqueue()) {
    const { maybeEnqueueAtlasInvalidation } = await import(
      "./jobs/atlas-invalidation"
    );
    await maybeEnqueueAtlasInvalidation(db, userId, lifecycleStartedAt);
  }
  const finalizedClaimRecords = await fetchClaimsByIds(
    db,
    allInsertedClaimRecords.map((claim) => claim.id),
  );

  const claimsToEmbed = finalizedClaimRecords.map((claimRecord) => ({
    claimId: claimRecord.id,
    predicate: claimRecord.predicate,
    statement: claimRecord.statement,
    status: claimRecord.status,
    statedAt: claimRecord.statedAt,
  }));

  await Promise.all([
    generateAndInsertClaimEmbeddings(db, claimsToEmbed),
    generateAndInsertNodeEmbeddings(db, detailsOfNewlyCreatedNodes),
  ]);

  // Honest presentation evidence for each freshly-inferred commitment, using
  // the source text we still hold in memory. Best-effort: never let it break
  // ingestion (the pass is itself fail-soft; we also guard the upsert).
  const newTaskNodes = detailsOfNewlyCreatedNodes.filter(
    (node) => node.nodeType === "Task",
  );
  for (const task of newTaskNodes) {
    try {
      const { excerpt, why } = await generateCommitmentPresentation({
        userId,
        content,
        taskLabel: task.label,
      });
      if (excerpt !== null || why !== null) {
        await withSourceWriteFence(
          db,
          { userId, sources: sourceWriteFences },
          (tx) =>
            upsertCommitmentPresentation(tx, {
              taskId: task.id,
              userId,
              sourceId,
              excerpt,
              why,
            }),
        );
      }
    } catch (error) {
      console.warn(
        `commitment presentation upsert failed for ${task.id}: ${String(error)}`,
      );
    }
  }

  // Enqueue profile synthesis for each subject whose active claim set may have
  // changed: any subject of an inserted claim, or of a claim removed by the
  // source-scoped replacement. The job itself is idempotent via a content hash.
  //
  // Identity re-evaluation runs from the same enqueue point (Phase 3.3): for
  // every affected node, run signals 3+4 against existing nodes and surface a
  // structured `identity.merge_proposal` log line on positive hits. Embedding
  // generation above is inline (Promise.all is awaited before this point), so
  // the reeval worker is guaranteed to see the new embedding for nodes that
  // were just created here.
  const affectedSubjectNodeIds = _collectAffectedSubjectNodeIds(
    allInsertedClaimRecords,
    deletedClaimRecords,
  );
  // Profile synthesis is the expensive trigger (one LLM call per node), so we
  // gate it on whether the durable profile could actually have moved: only
  // attribute-predicate claim changes feed the synthesis prompt. Relationship
  // changes still trigger identity-reeval (cheap, SQL/pgvector only).
  // An email Document keeps its source summary. Its quoted terms are not
  // profile evidence.
  const attributeAffectedSubjectNodeIds =
    _collectAttributeAffectedSubjectNodeIds(
      allInsertedClaimRecords,
      deletedClaimRecords,
    ).filter((id) => !isEmailContext(emailContext) || id !== linkedNodeId);
  if (
    affectedSubjectNodeIds.length > 0 ||
    attributeAffectedSubjectNodeIds.length > 0
  ) {
    await Promise.all([
      enqueueProfileSynthesisJobs(
        userId,
        attributeAffectedSubjectNodeIds,
        partitionKey,
      ),
      enqueueIdentityReevalJobs(userId, affectedSubjectNodeIds, partitionKey),
    ]);
  }

  debugGraph(detailsOfNewlyCreatedNodes, finalizedClaimRecords);

  return {
    newNodesCreated: detailsOfNewlyCreatedNodes.length,
    claimsCreated: finalizedClaimRecords.length,
  };
}

function _collectAffectedSubjectNodeIds(
  insertedClaimRecords: Array<typeof claims.$inferSelect>,
  deletedClaimRecords: Array<typeof claims.$inferSelect>,
): TypeId<"node">[] {
  const seen = new Set<TypeId<"node">>();
  for (const record of insertedClaimRecords) seen.add(record.subjectNodeId);
  for (const record of deletedClaimRecords) seen.add(record.subjectNodeId);
  return [...seen];
}

const ATTRIBUTE_PREDICATE_SET: ReadonlySet<string> = new Set(
  AttributePredicateEnum.options,
);

export function _collectAttributeAffectedSubjectNodeIds(
  insertedClaimRecords: Array<typeof claims.$inferSelect>,
  deletedClaimRecords: Array<typeof claims.$inferSelect>,
): TypeId<"node">[] {
  const seen = new Set<TypeId<"node">>();
  for (const record of insertedClaimRecords) {
    if (ATTRIBUTE_PREDICATE_SET.has(record.predicate)) {
      seen.add(record.subjectNodeId);
    }
  }
  for (const record of deletedClaimRecords) {
    if (ATTRIBUTE_PREDICATE_SET.has(record.predicate)) {
      seen.add(record.subjectNodeId);
    }
  }
  return [...seen];
}

// Debounce window: a multi-message burst that touches the same node within
// this window collapses to one synthesis. The job reads current state at run
// time, so the run captures every change in the burst, not just the trigger.
const PROFILE_SYNTHESIS_DEBOUNCE_MS = 5 * 60_000;

async function enqueueProfileSynthesisJobs(
  userId: string,
  nodeIds: TypeId<"node">[],
  partitionKey?: ContextPartitionKey,
): Promise<void> {
  if (nodeIds.length === 0 || shouldSkipJobEnqueue()) return;
  const { batchQueue } = await import("./queues");
  await Promise.all(
    nodeIds.map((nodeId) =>
      batchQueue.add(
        "profile-synthesis",
        {
          userId,
          ...(partitionKey !== undefined ? { partitionKey } : {}),
          nodeId,
        },
        {
          jobId: `profile-synthesis:${userId}:${nodeId}`,
          delay: PROFILE_SYNTHESIS_DEBOUNCE_MS,
          removeOnComplete: true,
          removeOnFail: 50,
        },
      ),
    ),
  );
}

async function enqueueIdentityReevalJobs(
  userId: string,
  nodeIds: TypeId<"node">[],
  partitionKey?: ContextPartitionKey,
): Promise<void> {
  if (nodeIds.length === 0 || shouldSkipJobEnqueue()) return;
  const { batchQueue } = await import("./queues");
  await Promise.all(
    nodeIds.map((nodeId) =>
      batchQueue.add(
        "identity-reeval",
        {
          userId,
          ...(partitionKey !== undefined ? { partitionKey } : {}),
          nodeId,
        },
        {
          jobId: `identity-reeval:${userId}:${nodeId}`,
          removeOnComplete: true,
          removeOnFail: 50,
        },
      ),
    ),
  );
}

async function _deleteExistingClaimsForSources(
  db: DrizzleDB,
  userId: string,
  sourceIds: TypeId<"source">[],
): Promise<Array<typeof claims.$inferSelect>> {
  const uniqueSourceIds = [...new Set(sourceIds)];
  if (uniqueSourceIds.length === 0) return [];

  return db
    .delete(claims)
    .where(
      and(eq(claims.userId, userId), inArray(claims.sourceId, uniqueSourceIds)),
    )
    .returning();
}

function _deduplicateLlmNodes(llmNodes: LlmOutputNode[]): LlmOutputNode[] {
  const seen = new Set<string>();
  return llmNodes.filter((node) => {
    if (seen.has(node.id)) return false;
    seen.add(node.id);
    return true;
  });
}

function _deduplicateLlmClaims(
  llmClaims: LlmOutputRelationshipClaim[],
): LlmOutputRelationshipClaim[] {
  const seenClaimKeys = new Set<string>();
  return llmClaims.filter((claim) => {
    const key = `${claim.subjectId}|${claim.objectId}|${claim.predicate}|${claim.statement}|${claim.sourceRef}|${claim.assertionKind}`;
    if (seenClaimKeys.has(key)) return false;
    seenClaimKeys.add(key);
    return true;
  });
}

function _deduplicateLlmAttributeClaims(
  llmClaims: LlmOutputAttributeClaim[],
): LlmOutputAttributeClaim[] {
  const seenClaimKeys = new Set<string>();
  return llmClaims.filter((claim) => {
    const key = `${claim.subjectId}|${claim.predicate}|${claim.objectValue}|${claim.statement}|${claim.sourceRef}|${claim.assertionKind}`;
    if (seenClaimKeys.has(key)) return false;
    seenClaimKeys.add(key);
    return true;
  });
}

function _deduplicateLlmAliases(
  llmAliases: LlmOutputAlias[],
): LlmOutputAlias[] {
  const seenAliasKeys = new Set<string>();
  return llmAliases.filter((alias) => {
    const key = `${alias.subjectId}|${normalizeAliasText(alias.aliasText)}`;
    if (seenAliasKeys.has(key)) return false;
    seenAliasKeys.add(key);
    return true;
  });
}

function _formatOpenCommitmentsSection(
  openCommitments: OpenCommitment[],
  allowTrustedStatusChanges: boolean,
): string {
  const header = `CURRENT OPEN TASKS:
These are the user's currently open Task nodes. Each line lists the task's existing nodeId, label, current status, owner, and due date. RULES:
- If the source mentions completing, abandoning, or progressing one of these tasks, emit an attribute claim with predicate \`HAS_TASK_STATUS\` (objectValue one of "pending", "in_progress", "done", "abandoned") whose subjectId is the task's existingNodeId shown below. DO NOT create a new Task node for it.
- Only emit \`HAS_TASK_STATUS\`, \`ASSIGNED_TO\`, or \`DUE_ON\` claims for these existing tasks if their status, owner, or due date has actually changed in the source. Tasks whose state is unchanged should NOT be re-emitted.
- A "task" is a concrete, actionable item a specific person still has to DO. Only create one when the source establishes a real action item with a clear owner.
- DO NOT manufacture tasks from any of the following:
  - assistant suggestions, proposals, offers, or recommendations the user did not take up (e.g. "you could try…", "maybe set up a…", "we should…", "want me to…");
  - recaps, summaries, or reflections about what already happened;
  - general planning, brainstorming, venting, or discussion the user did not commit to acting on;
  - the existence of the conversation itself — NEVER create a "check-in", "weekly planning", "review", or similar meta task that merely restates that this conversation took place.
- A Task node's label must be a short imperative action (e.g. "Book Zouk social tickets"), NOT a topic, a date, or a description of the conversation. NEVER put a multi-point summary, recap, or transcript of the conversation into a Task node's label or description.
- For a genuine brand-new task not in this list, create a new Task node with a temporary id (e.g. "temp_task_1") and emit \`HAS_TASK_STATUS=pending\` (and \`ASSIGNED_TO\` / \`DUE_ON\` as applicable). Every newly created task is recorded as TENTATIVE (unconfirmed) and surfaced to the user to confirm — ingestion never creates a firm commitment, and the \`assertionKind\` you put on a new task's status claim does not change that. Do NOT lower the bar above just because the task will be tentative: still only create one when the source establishes a real action item.`;

  const emailRule = allowTrustedStatusChanges
    ? ""
    : `
- For email evidence, every emitted HAS_TASK_STATUS remains assistant_inferred and cannot confirm acceptance or abandon a task. A current message may mark the exact cited request done only with lifecycle "completion", or return it to pending only with a material lifecycle "revision", under the EMAIL EXTRACTION RULES and EMAIL REQUEST HISTORY below.`;

  if (openCommitments.length === 0) {
    return `${header}${emailRule}
- (no open tasks)`;
  }

  const lines = openCommitments.map((commitment) => {
    const label = commitment.label ?? "(unlabeled task)";
    const ownerPart = commitment.owner?.label
      ? `; owner: ${commitment.owner.label}`
      : commitment.owner
        ? `; ownerNodeId: ${commitment.owner.nodeId}`
        : "";
    const duePart = commitment.dueOn ? `; dueOn: ${commitment.dueOn}` : "";
    return `- existingNodeId: ${commitment.taskId}; label: ${label}; status: ${commitment.status}${ownerPart}${duePart}`;
  });

  return `${header}${emailRule}
${lines.join("\n")}`;
}

/**
 * Render the unconfirmed candidate tasks (inferred status) so the extractor
 * can reuse their nodes instead of minting duplicates, and can *promote* one
 * when the source corroborates it. Distinct from open tasks: these are
 * tentative until the user confirms. Empty list → section omitted entirely.
 */
function _formatCandidateCommitmentsSection(
  candidateCommitments: OpenCommitment[],
  allowConfirmation: boolean,
): string {
  if (candidateCommitments.length === 0) return "";

  const header = `CANDIDATE TASKS (UNCONFIRMED):
These are tasks the assistant previously *inferred* but the user has not confirmed. Each line lists the candidate's existing nodeId, label, status, owner, and due date. RULES:
- If THIS source shows the user explicitly stating, acting on, or agreeing to one of these, emit a \`HAS_TASK_STATUS\` attribute claim with assertionKind "user" whose subjectId is the candidate's existingNodeId below. This confirms it — DO NOT create a new Task node.
- If the source completes or abandons one, emit the matching \`HAS_TASK_STATUS\` (assertionKind "user") against its existingNodeId.
- If the source neither corroborates nor changes a candidate, do NOT re-emit it.
- NEVER create a new Task node for something already listed here.`;

  const emailRule = allowConfirmation
    ? ""
    : `
- Email evidence cannot confirm acceptance or abandon this candidate. Any HAS_TASK_STATUS remains assistant_inferred. A current message may mark the exact cited request done only with lifecycle "completion", or revise it under the EMAIL EXTRACTION RULES and EMAIL REQUEST HISTORY below.`;

  const lines = candidateCommitments.map((commitment) => {
    const label = commitment.label ?? "(unlabeled task)";
    const ownerPart = commitment.owner?.label
      ? `; owner: ${commitment.owner.label}`
      : commitment.owner
        ? `; ownerNodeId: ${commitment.owner.nodeId}`
        : "";
    const duePart = commitment.dueOn ? `; dueOn: ${commitment.dueOn}` : "";
    return `- existingNodeId: ${commitment.taskId}; label: ${label}; status: ${commitment.status}${ownerPart}${duePart}`;
  });

  return `${header}${emailRule}
${lines.join("\n")}`;
}

function _prepareInitialNodeMappings(similarNodes: SimilarNodeForPrompt[]) {
  const existingNodeMapper = new TemporaryIdMapper<
    SimilarNodeForPrompt,
    string
  >((item, index) => `existing_${item.type.toLowerCase()}_${index + 1}`);

  const mappedExistingNodes = existingNodeMapper.mapItems(similarNodes);

  const idMap = new Map<string, TypeId<"node">>();
  const nodeLabels = new Map<TypeId<"node">, string>();

  for (const mappedNode of mappedExistingNodes) {
    idMap.set(mappedNode.tempId, mappedNode.id);
    idMap.set(mappedNode.id.toString(), mappedNode.id);
    if (mappedNode.label) {
      nodeLabels.set(mappedNode.id, mappedNode.label);
    }
  }

  const nodesForPromptFormatting: NodeForLLMPrompt[] = mappedExistingNodes.map(
    (mappedNode) => ({
      id: mappedNode.id.toString(),
      type: mappedNode.type,
      label: mappedNode.label,
      description: mappedNode.description,
      tempId: mappedNode.tempId,
      timestamp: mappedNode.timestamp,
    }),
  );

  return { nodesForPromptFormatting, idMap, nodeLabels };
}

async function _fetchSourceContext(
  db: DrizzleDB,
  userId: string,
  sourceId: TypeId<"source">,
): Promise<{
  scope: Scope;
  partitionKey: ContextPartitionKey | null;
  metadata: unknown;
}> {
  const [row] = await db
    .select({
      scope: sources.scope,
      partitionKey: sources.partitionKey,
      metadata: sources.metadata,
    })
    .from(sources)
    .where(and(eq(sources.userId, userId), eq(sources.id, sourceId)))
    .limit(1);
  if (!row)
    throw new Error(`Source ${sourceId} was not found for user ${userId}`);
  return row;
}

async function _fetchSourceWriteFences(
  db: DrizzleDB,
  userId: string,
  sourceIds: TypeId<"source">[],
): Promise<
  Array<{ sourceId: TypeId<"source">; expectedSourceVersion: number }>
> {
  const uniqueSourceIds = [...new Set(sourceIds)];
  const rows = await db
    .select({ id: sources.id, version: sources.version })
    .from(sources)
    .where(
      and(eq(sources.userId, userId), inArray(sources.id, uniqueSourceIds)),
    );
  if (rows.length !== uniqueSourceIds.length) {
    throw new Error("A cited source was removed before extraction began");
  }
  return rows.map((row) => ({
    sourceId: row.id,
    expectedSourceVersion: row.version,
  }));
}

async function _fetchNodeTypeMap(
  db: DrizzleDB,
  userId: string,
  nodeIds: TypeId<"node">[],
): Promise<Map<TypeId<"node">, NodeType>> {
  const uniqueNodeIds = [...new Set(nodeIds)];
  if (uniqueNodeIds.length === 0) return new Map();

  const nodeRows = await db
    .select({ id: nodes.id, nodeType: nodes.nodeType })
    .from(nodes)
    .where(and(eq(nodes.userId, userId), inArray(nodes.id, uniqueNodeIds)));

  return new Map(nodeRows.map((node) => [node.id, node.nodeType]));
}

async function _processAndInsertNewNodes(
  db: DrizzleDB,
  userId: string,
  scope: Scope,
  partitionKey: ContextPartitionKey | undefined,
  uniqueParsedLlmNodes: LlmOutputNode[],
  idMap: Map<string, TypeId<"node">>,
  nodeLabels: Map<TypeId<"node">, string>,
  preserveEmailTaskIdentity = false,
): Promise<ProcessedNode[]> {
  const detailsOfNewlyCreatedNodes: ProcessedNode[] = [];

  // Local cache so two LLM nodes with the same (type, canonical) within one
  // extraction collapse to the same id without re-running identity
  // resolution. The previous batched query did the same; we preserve that.
  const localByKey = new Map<string, TypeId<"node">>();

  for (const llmNode of uniqueParsedLlmNodes) {
    if (idMap.has(llmNode.id)) {
      continue;
    }

    const canonical = normalizeLabel(llmNode.label);
    const localKey =
      preserveEmailTaskIdentity && llmNode.type === "Task"
        ? llmNode.id
        : `${llmNode.type}|${canonical}`;
    const localHit = localByKey.get(localKey);
    if (localHit) {
      idMap.set(llmNode.id, localHit);
      const cachedLabel = nodeLabels.get(localHit);
      if (cachedLabel) {
        nodeLabels.set(localHit, cachedLabel);
      }
      continue;
    }

    // Identity resolution: signals 1 (canonical label) and 2 (alias) are the
    // ones we can run pre-embedding. Signals 3 (embedding similarity) and 4
    // (claim profile compat) require artifacts that don't exist yet for a
    // not-yet-inserted node, so they're left to the background re-evaluation
    // pass (Phase 3.3).
    const resolution =
      preserveEmailTaskIdentity && llmNode.type === "Task"
        ? { resolvedNodeId: undefined }
        : await resolveIdentity({
            userId,
            candidate: {
              proposedLabel: llmNode.label,
              normalizedLabel: canonical,
              nodeType: llmNode.type,
              scope,
              ...(partitionKey !== undefined ? { partitionKey } : {}),
            },
          });

    if (resolution.resolvedNodeId) {
      idMap.set(llmNode.id, resolution.resolvedNodeId);
      localByKey.set(localKey, resolution.resolvedNodeId);
      const [existingMetadata] = await db
        .select({ label: nodeMetadata.label })
        .from(nodeMetadata)
        .where(eq(nodeMetadata.nodeId, resolution.resolvedNodeId))
        .limit(1);
      if (existingMetadata?.label) {
        nodeLabels.set(resolution.resolvedNodeId, existingMetadata.label);
      }
      continue;
    }

    const [insertedNodeRecord] = await db
      .insert(nodes)
      .values({
        userId,
        nodeType: llmNode.type,
        ...(partitionKey !== undefined ? { partitionKey } : {}),
      })
      .returning();

    if (!insertedNodeRecord) {
      console.warn(`Failed to insert node: ${llmNode.label}`);
      continue;
    }

    await db.insert(nodeMetadata).values({
      nodeId: insertedNodeRecord.id,
      label: llmNode.label,
      canonicalLabel: canonical,
      description: llmNode.description,
      additionalData: {},
    });

    idMap.set(llmNode.id, insertedNodeRecord.id);
    nodeLabels.set(insertedNodeRecord.id, llmNode.label);
    localByKey.set(localKey, insertedNodeRecord.id);

    detailsOfNewlyCreatedNodes.push({
      id: insertedNodeRecord.id,
      label: llmNode.label,
      description: llmNode.description ?? undefined,
      nodeType: llmNode.type,
    });
  }
  return detailsOfNewlyCreatedNodes;
}

async function _processAndInsertLlmClaims(
  db: DrizzleDB,
  userId: string,
  defaultStatedAt: Date,
  uniqueParsedLlmClaims: LlmOutputRelationshipClaim[],
  uniqueParsedLlmAttributeClaims: LlmOutputAttributeClaim[],
  idMap: Map<string, TypeId<"node">>,
  sourceRefMap: Map<string, SourceRef>,
  sourceType: SourceType,
  speakerMap: ExtractGraphSpeakerMap | undefined,
  newTaskNodeIds: Set<TypeId<"node">>,
  partitionKey: ContextPartitionKey | undefined,
  emailContext: SourceContext | null,
  emailResolutions: ReadonlyMap<
    LlmOutputAttributeClaim,
    EmailRequestResolution
  >,
): Promise<Array<typeof claims.$inferSelect>> {
  const claimInserts: Array<typeof claims.$inferInsert> = [];
  const sourceScopeMap = await _fetchSourceScopeMap(
    db,
    userId,
    [...sourceRefMap.values()].map((sourceRef) => sourceRef.sourceId),
  );
  const sourceIdsByRef = new Map(
    [...sourceRefMap.entries()].map(([sourceRef, value]) => [
      sourceRef,
      value.sourceId,
    ]),
  );
  const relationshipNodeIds = new Set<TypeId<"node">>();
  for (const llmClaim of uniqueParsedLlmClaims) {
    const subjectNodeId = idMap.get(llmClaim.subjectId);
    const objectNodeId = idMap.get(llmClaim.objectId);
    if (subjectNodeId) relationshipNodeIds.add(subjectNodeId);
    if (objectNodeId) relationshipNodeIds.add(objectNodeId);
  }
  for (const llmClaim of uniqueParsedLlmAttributeClaims) {
    if (llmClaim.predicate !== "HAS_TASK_STATUS") continue;
    const subjectNodeId = idMap.get(llmClaim.subjectId);
    if (subjectNodeId) relationshipNodeIds.add(subjectNodeId);
  }
  const nodeTypes = await _fetchNodeTypeMap(db, userId, [
    ...relationshipNodeIds,
  ]);

  for (const llmClaim of uniqueParsedLlmClaims) {
    const subjectNodeId = idMap.get(llmClaim.subjectId);
    const objectNodeId = idMap.get(llmClaim.objectId);
    const claimSource = _resolveClaimSource(
      llmClaim.sourceRef,
      llmClaim.statedAt,
      defaultStatedAt,
      sourceRefMap,
    );

    if (!subjectNodeId || !objectNodeId) {
      console.warn(
        `Skipping claim with invalid node references: ${llmClaim.subjectId} -> ${llmClaim.objectId}`,
      );
      continue;
    }

    if (!claimSource) {
      console.warn(
        `Skipping claim with invalid sourceRef: ${llmClaim.sourceRef}`,
      );
      continue;
    }

    const scope = sourceScopeMap.get(claimSource.sourceId);
    if (!scope) {
      console.warn(
        `Skipping claim with source outside user scope: ${llmClaim.sourceRef}`,
      );
      continue;
    }

    const provenance = _resolveAssertedByKind(llmClaim, sourceType, speakerMap);
    if (provenance === null) continue;

    const subjectType = nodeTypes.get(subjectNodeId);
    const objectType = nodeTypes.get(objectNodeId);
    if (!subjectType || !objectType) {
      console.warn(
        `Skipping relationship claim with unresolved node types: ${llmClaim.subjectId} -> ${llmClaim.objectId}`,
      );
      continue;
    }

    try {
      assertRelationshipPredicateShape({
        predicate: llmClaim.predicate,
        subjectType,
        objectType,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`Skipping invalid relationship claim shape: ${message}`);
      continue;
    }

    claimInserts.push({
      userId,
      subjectNodeId,
      objectNodeId,
      predicate: llmClaim.predicate,
      statement: llmClaim.statement,
      description: llmClaim.statement,
      sourceId: claimSource.sourceId,
      ...(partitionKey !== undefined ? { partitionKey } : {}),
      scope,
      assertedByKind:
        emailContext === null ? provenance.kind : "assistant_inferred",
      assertedByNodeId: provenance.nodeId,
      statedAt:
        [...emailResolutions].find(
          ([status]) => status.subjectId === llmClaim.subjectId,
        )?.[1].statedAt ?? claimSource.statedAt,
      validFrom:
        emailContext === null
          ? _parseOptionalDate(llmClaim.validFrom)
          : undefined,
      validTo:
        emailContext === null
          ? _parseOptionalDate(llmClaim.validTo)
          : undefined,
      status: "active",
    });
  }

  for (const llmClaim of uniqueParsedLlmAttributeClaims) {
    const subjectNodeId = idMap.get(llmClaim.subjectId);
    const claimSource = _resolveClaimSource(
      llmClaim.sourceRef,
      llmClaim.statedAt,
      defaultStatedAt,
      sourceRefMap,
    );

    if (!subjectNodeId) {
      console.warn(
        `Skipping attribute claim with invalid node reference: ${llmClaim.subjectId}`,
      );
      continue;
    }

    if (
      llmClaim.predicate === "HAS_TASK_STATUS" &&
      nodeTypes.get(subjectNodeId) !== "Task"
    ) {
      console.warn(
        `Skipping HAS_TASK_STATUS claim whose subject is not a Task: ${llmClaim.subjectId}`,
      );
      continue;
    }

    if (!claimSource) {
      console.warn(
        `Skipping attribute claim with invalid sourceRef: ${llmClaim.sourceRef}`,
      );
      continue;
    }

    const scope = sourceScopeMap.get(claimSource.sourceId);
    if (!scope) {
      console.warn(
        `Skipping attribute claim with source outside user scope: ${llmClaim.sourceRef}`,
      );
      continue;
    }

    const provenance = _resolveAssertedByKind(llmClaim, sourceType, speakerMap);
    if (provenance === null) continue;

    // HAS_TASK_STATUS carries the canonical TaskStatusEnum vocabulary the
    // open-commitments read model parses. The LLM is *instructed* to emit one
    // of the four values but doesn't always comply, and this bulk insert
    // bypasses `createClaim`'s validation — so coerce here and drop anything
    // we can't confidently map rather than poisoning the store.
    let objectValue = llmClaim.objectValue;
    if (llmClaim.predicate === "HAS_TASK_STATUS") {
      const coerced = coerceTaskStatus(objectValue);
      if (coerced === null) {
        console.warn(
          `Skipping HAS_TASK_STATUS claim with off-vocabulary objectValue: ${JSON.stringify(
            llmClaim.objectValue,
          )}`,
        );
        continue;
      }
      objectValue = coerced;
    }

    // Background ingestion never mints a firm commitment. Any task created
    // during document/conversation ingestion is recorded as tentative (the
    // candidate band), regardless of what the model asserts about who
    // committed to it — we don't trust a passive ingest to manufacture an
    // obligation. Firm commitments arise only from explicit user action: the
    // candidate-confirmation flow (a later HAS_TASK_STATUS against the
    // *existing* task node, which is not in `newTaskNodeIds`) or the commitment
    // write APIs. Email is also passive evidence, so even a status update to
    // an existing email-matched task remains in the candidate band.
    const assertedByKind =
      llmClaim.predicate === "HAS_TASK_STATUS"
        ? resolveTaskStatusProvenance({
            extractedKind: provenance.kind,
            isNewTask: newTaskNodeIds.has(subjectNodeId),
            context: emailContext,
          })
        : provenance.kind;

    const emailResolution = emailResolutions.get(llmClaim);
    const requestEvidence =
      emailResolution?.evidence ??
      (emailContext === null
        ? null
        : buildCommitmentRequestEvidence({
            context: emailContext,
            claim: llmClaim,
            claimSourceId: claimSource.sourceId,
            sourceIdsByRef,
          }));

    claimInserts.push({
      userId,
      subjectNodeId,
      objectValue: emailResolution?.status ?? objectValue,
      predicate: llmClaim.predicate,
      statement: llmClaim.statement,
      description: llmClaim.statement,
      sourceId: claimSource.sourceId,
      ...(partitionKey !== undefined ? { partitionKey } : {}),
      scope,
      assertedByKind,
      assertedByNodeId: provenance.nodeId,
      statedAt: emailResolution?.statedAt ?? claimSource.statedAt,
      validFrom:
        emailContext === null
          ? _parseOptionalDate(llmClaim.validFrom)
          : undefined,
      validTo:
        emailContext === null
          ? _parseOptionalDate(llmClaim.validTo)
          : undefined,
      ...(requestEvidence !== null ? { metadata: { requestEvidence } } : {}),
      status: "active",
    });
  }

  if (claimInserts.length === 0) {
    return [];
  }

  const insertedClaimRecords = await db
    .insert(claims)
    .values(claimInserts)
    .returning();

  return insertedClaimRecords;
}

/**
 * Synthesize a default candidate-band `HAS_TASK_STATUS` for any Task node
 * created in this run that did not receive a usable status claim — the LLM
 * either omitted it or emitted an off-vocabulary value that `coerceTaskStatus`
 * dropped. Without this, the Task would be a statusless node: invisible to every
 * commitment surface (which all anchor on HAS_TASK_STATUS) yet present in
 * node/type/search queries. Scoped to brand-new tasks only; existing tasks
 * (including ones whose status is legitimately being changed elsewhere) are
 * never touched. Returns the inserted claim records so the caller threads them
 * through lifecycle + embeddings exactly like extracted claims.
 */
async function _synthesizeMissingTaskStatuses(
  db: DrizzleDB,
  userId: string,
  newlyCreatedNodes: ProcessedNode[],
  insertedClaimRecords: Array<typeof claims.$inferSelect>,
  sourceId: TypeId<"source">,
  scope: Scope,
  statedAt: Date,
  partitionKey: ContextPartitionKey | undefined,
): Promise<Array<typeof claims.$inferSelect>> {
  const newTaskNodes = newlyCreatedNodes.filter(
    (node) => node.nodeType === "Task",
  );
  if (newTaskNodes.length === 0) return [];

  const tasksWithStatus = new Set(
    insertedClaimRecords
      .filter((claim) => claim.predicate === "HAS_TASK_STATUS")
      .map((claim) => claim.subjectNodeId),
  );
  const missing = newTaskNodes.filter((task) => !tasksWithStatus.has(task.id));
  if (missing.length === 0) return [];

  console.warn(
    `extract-graph: synthesizing default '${DEFAULT_TASK_STATUS}' HAS_TASK_STATUS for ${missing.length} Task node(s) the extractor left statusless: ${missing
      .map((task) => task.id)
      .join(", ")}`,
  );

  return db
    .insert(claims)
    .values(
      missing.map((task) => ({
        userId,
        subjectNodeId: task.id,
        objectValue: DEFAULT_TASK_STATUS,
        predicate: "HAS_TASK_STATUS" as const,
        statement: defaultTaskStatusStatement(task.label),
        description: defaultTaskStatusStatement(task.label),
        sourceId,
        ...(partitionKey !== undefined ? { partitionKey } : {}),
        scope,
        assertedByKind: DEFAULT_TASK_STATUS_KIND,
        statedAt,
        status: "active" as const,
      })),
    )
    .returning();
}

async function _fetchSourceScopeMap(
  db: DrizzleDB,
  userId: string,
  sourceIds: TypeId<"source">[],
): Promise<Map<TypeId<"source">, Scope>> {
  const uniqueSourceIds = [...new Set(sourceIds)];
  if (uniqueSourceIds.length === 0) return new Map();

  const sourceRows = await db
    .select({ id: sources.id, scope: sources.scope })
    .from(sources)
    .where(
      and(eq(sources.userId, userId), inArray(sources.id, uniqueSourceIds)),
    );

  return new Map(sourceRows.map((source) => [source.id, source.scope]));
}

async function _processAndRecordLlmMetrics({
  db,
  userId,
  partitionKey,
  sourceId,
  metrics,
  idMap,
}: {
  db: DrizzleDB;
  userId: string;
  partitionKey?: ContextPartitionKey;
  sourceId: TypeId<"source">;
  metrics: LlmOutputMetrics | null | undefined;
  idMap: Map<string, TypeId<"node">>;
}): Promise<void> {
  const observations = (metrics?.standalone ?? []).map((observation) => ({
    metric: observation.metric,
    value: observation.value,
    occurredAt: new Date(observation.occurredAt),
    note: observation.note ?? null,
  }));

  const events = (metrics?.events ?? []).flatMap((event) => {
    const eventNodeId =
      event.eventNodeId == null ? undefined : idMap.get(event.eventNodeId);
    if (event.eventNodeId != null && eventNodeId === undefined) {
      console.warn(
        `Metric event will create its own node because the referenced node was not found: ${event.eventNodeId}`,
      );
    }

    if (eventNodeId !== undefined) {
      observations.push(
        ...event.observations.map((observation) => ({
          metric: observation.metric,
          value: observation.value,
          occurredAt: new Date(event.occurredAt),
          note: observation.note ?? null,
          eventNodeId,
        })),
      );
      return [];
    }

    return [
      {
        eventKey: event.eventKey,
        label: event.label,
        occurredAt: new Date(event.occurredAt),
        observations: event.observations.map((observation) => ({
          metric: observation.metric,
          value: observation.value,
          note: observation.note ?? null,
        })),
      },
    ];
  });

  if (observations.length === 0 && events.length === 0) return;
  const result = await recordMetricObservations(
    {
      userId,
      partitionKey,
      source: { sourceId },
      createDefinitions: false,
      replaceSourceObservations: true,
      events,
      observations,
    },
    db,
  );
  const skippedUnknownDefinition = result.errors.filter(
    (error) => error.code === "DEFINITION_NOT_FOUND",
  );
  if (skippedUnknownDefinition.length > 0) {
    console.warn(
      `Skipped ${skippedUnknownDefinition.length} metric observation(s) referencing unknown metric definitions during ingestion of source ${sourceId}`,
    );
  }
}

function _defaultAssertedByKind(sourceType: SourceType): AssertedByKind {
  if (sourceType === "document") return "document_author";
  return "user";
}

interface ResolvedProvenance {
  kind: AssertedByKind;
  /** Required (and only allowed) when `kind === 'participant'`. */
  nodeId: TypeId<"node"> | null;
}

/**
 * Resolve the per-claim `assertedByKind` (and `assertedByNodeId` for
 * participants), defending against missing or unsupported values from the
 * LLM.
 *
 * Without a `speakerMap`, behavior is unchanged from PR 4i:
 *   - Null/undefined kind → fall back to per-sourceType default and warn.
 *   - `participant` → unsupported; skip and warn.
 *   - Otherwise → use the LLM's value.
 *
 * With a `speakerMap` (transcript ingestion), `assertedBySpeakerLabel` is
 * required and resolved through the map:
 *   - user-self speaker → `kind = 'user'`.
 *   - any other resolved speaker → `kind = 'participant'`,
 *     `nodeId = resolved nodeId`.
 *   - unresolvable label → reject the claim with a warning.
 *
 * Returns `null` if the claim should be skipped.
 */
function _resolveAssertedByKind(
  llmClaim: {
    assertionKind?: AssertedByKind | undefined;
    assertedBySpeakerLabel?: string | null | undefined;
    sourceRef: string;
  },
  sourceType: SourceType,
  speakerMap: ExtractGraphSpeakerMap | undefined,
): ResolvedProvenance | null {
  if (speakerMap && speakerMap.size > 0) {
    return _resolveTranscriptProvenance(llmClaim, speakerMap);
  }

  if (!llmClaim.assertionKind) {
    const fallback = _defaultAssertedByKind(sourceType);
    console.warn(
      `LLM omitted assertionKind for claim from sourceRef ${llmClaim.sourceRef}; falling back to ${fallback}.`,
    );
    return { kind: fallback, nodeId: null };
  }

  if (llmClaim.assertionKind === "participant") {
    console.warn(
      `Skipping participant claim from sourceRef ${llmClaim.sourceRef}: transcript ingestion not yet supported.`,
    );
    return null;
  }

  return { kind: llmClaim.assertionKind, nodeId: null };
}

function _resolveTranscriptProvenance(
  llmClaim: {
    assertionKind?: AssertedByKind | undefined;
    assertedBySpeakerLabel?: string | null | undefined;
    sourceRef: string;
  },
  speakerMap: ExtractGraphSpeakerMap,
): ResolvedProvenance | null {
  const label = llmClaim.assertedBySpeakerLabel?.trim();
  if (!label) {
    console.warn(
      `Skipping transcript claim from sourceRef ${llmClaim.sourceRef}: missing assertedBySpeakerLabel.`,
    );
    return null;
  }
  const speaker = _lookupSpeaker(speakerMap, label);
  if (!speaker) {
    console.warn(
      `Skipping transcript claim from sourceRef ${llmClaim.sourceRef}: unresolvable speaker label '${label}'.`,
    );
    return null;
  }
  if (speaker.isUserSelf) {
    // Honor an explicit `user_confirmed` only; otherwise collapse to `user`.
    const kind: AssertedByKind =
      llmClaim.assertionKind === "user_confirmed" ? "user_confirmed" : "user";
    return { kind, nodeId: null };
  }
  return { kind: "participant", nodeId: speaker.nodeId };
}

function _lookupSpeaker(
  speakerMap: ExtractGraphSpeakerMap,
  label: string,
): SpeakerMapEntry | undefined {
  const direct = speakerMap.get(label);
  if (direct) return direct;
  // Case-insensitive fallback so the LLM doesn't have to match casing
  // exactly (the prompt asks it to, but the model occasionally normalizes).
  const target = label.toLowerCase();
  for (const [key, value] of speakerMap.entries()) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

function _formatSpeakerMapSection(
  speakerMap: ExtractGraphSpeakerMap | undefined,
): string {
  if (!speakerMap || speakerMap.size === 0) return "";
  const lines = [...speakerMap.entries()].map(([label, entry]) => {
    const role = entry.isUserSelf
      ? "user-self (the user / 'you')"
      : "other-participant";
    return `- speakerLabel: ${label}; nodeId: ${entry.nodeId}; role: ${role}`;
  });
  return `Speakers in this transcript:
For each claim, set "assertedBySpeakerLabel" to the speaker who said it, using these labels exactly. Claims whose speaker label is missing or not in this list will be dropped.
When a speaker states a fact about themselves (first-person "I…/my…"), use that speaker's nodeId above as the claim's subjectId — do NOT mint a new node for a speaker already listed here. When a speaker takes on a task ("I'll send it"), use that speaker's nodeId as the objectId of the task's ASSIGNED_TO claim. In particular, attribute the user-self speaker's self-statements and tasks to their nodeId, never to a newly created or existing same-named node.
${lines.join("\n")}`;
}

function _formatUserSelfSection(
  userSelfNodeId: TypeId<"node"> | undefined,
): string {
  if (!userSelfNodeId) return "";
  return `The user:
- nodeId: ${userSelfNodeId}; the account owner, who writes the role="user" messages ("I", "me", "my").
Use this nodeId for every claim about the user: as the subjectId of facts about the user, and as the objectId of ASSIGNED_TO for a task the user will do. Do NOT create a Person node for the user, and do NOT use another Person node for the user because its name matches. Never use this nodeId for anyone else.

`;
}

async function _processAndInsertLlmAliases(
  db: DrizzleDB,
  userId: string,
  uniqueParsedLlmAliases: LlmOutputAlias[],
  idMap: Map<string, TypeId<"node">>,
): Promise<void> {
  for (const llmAlias of uniqueParsedLlmAliases) {
    const canonicalNodeId = idMap.get(llmAlias.subjectId);
    if (!canonicalNodeId) {
      console.warn(
        `Skipping alias with invalid node reference: ${llmAlias.subjectId}`,
      );
      continue;
    }

    if (normalizeAliasText(llmAlias.aliasText).length === 0) {
      console.warn(
        `Skipping empty alias for node reference: ${llmAlias.subjectId}`,
      );
      continue;
    }

    await createAlias(db, {
      userId,
      canonicalNodeId,
      aliasText: llmAlias.aliasText,
    });
  }
}

function _resolveClaimSource(
  sourceRef: string,
  statedAt: string | null | undefined,
  defaultStatedAt: Date,
  sourceRefMap: Map<string, SourceRef>,
): { sourceId: TypeId<"source">; statedAt: Date } | null {
  const source = sourceRefMap.get(sourceRef);
  if (!source) return null;

  return {
    sourceId: source.sourceId,
    statedAt:
      _parseOptionalDate(statedAt) ?? source.statedAt ?? defaultStatedAt,
  };
}

function _parseOptionalDate(
  value: string | null | undefined,
): Date | undefined {
  return value == null ? undefined : new Date(value);
}
