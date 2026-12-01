import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type AgentExecutionDocument = AgentExecution & Document<Types.ObjectId>;

// Read-only from the NestJS side — python-agent is the sole writer (see
// python-agent/app/observability/execution_store.py), persisting what
// app/observability/tracing.py's traced_llm_call/traced_tool_call already
// compute. Field names are camelCase to match python-agent's writes, which
// deliberately mirror this database's existing convention (Conversation,
// DailyReport, TimelineEvent, ...) rather than Python's native snake_case.
// Nothing here is `required` at the Mongoose level — this schema exists for
// typed queries, not to validate documents this app never creates.
//
// Deliberately does NOT carry customerCharge/haiveCreditsUsed: this
// collection is python-agent's raw provider-cost trace (one row per LLM/
// tool call, priced before any margin is applied), not the customer-facing
// charge. That already lives, per settled chat turn, in WalletTransaction's
// AI_USAGE rows (amountCredits IS haiveCreditsUsed; metadata.providerCostUsd
// is the cost this row's costUsd rolls up from) — duplicating it here would
// denormalize billing detail backward into an internal accounting
// collection, which the original design explicitly avoids.
@Schema({ collection: 'agent_executions', timestamps: true })
export class AgentExecution {
  @Prop({ index: true })
  organizationId?: string;

  @Prop({ index: true })
  userId?: string;

  @Prop({ index: true })
  conversationId?: string;

  // Correlates every LLM call made during one chat turn back to the billing
  // reservation that pre-authorized it (see billing/reservation.service.ts)
  // — python-agent mints this once per turn (routes/chat.py) and threads it
  // through every traced_llm_call site touched. Settlement sums this
  // collection's rows by requestId; nothing billing-derived (credits
  // charged, margin) is ever written back onto this schema — this remains
  // python-agent's exclusive internal-accounting write, billing detail
  // lives in wallet_transactions instead.
  @Prop({ index: true })
  requestId?: string;

  @Prop({ enum: ['llm', 'tool'], index: true })
  kind: 'llm' | 'tool';

  @Prop()
  name: string;

  @Prop({ index: true })
  provider?: 'anthropic' | 'groq';

  @Prop()
  model?: string;

  @Prop()
  inputTokens?: number;

  @Prop()
  outputTokens?: number;

  // Anthropic prompt-cache write/read tokens — reported separately by the
  // provider and NOT already included in inputTokens/totalTokens (see
  // python-agent/app/observability/cost.py's docstring). Undefined on rows
  // written before this field existed, and always 0 (not undefined) for
  // providers/calls that don't use prompt caching.
  @Prop()
  cacheCreationInputTokens?: number;

  @Prop()
  cacheReadInputTokens?: number;

  // Always inputTokens + outputTokens when both are present — stored
  // directly (not a virtual) so it's queryable/aggregatable without a
  // pipeline stage recomputing it on every read.
  @Prop()
  totalTokens?: number;

  @Prop({ type: Number })
  costUsd?: number | null;

  // Set by python-agent only where the cost a customer is charged from, when no
  // ProviderPricing row matches, differs from the provider cost in costUsd (see
  // python-agent/app/observability/cost.py). Read by ReservationService alone.
  @Prop({ type: Number })
  settlementCostUsd?: number;

  // This collection's cost is always USD (python-agent's provider-cost
  // accounting never converts currency) — stored explicitly rather than
  // left implicit, so a reader never has to assume it.
  @Prop({ default: 'USD' })
  currency: string;

  @Prop()
  latencyMs: number;

  @Prop()
  success: boolean;

  @Prop()
  error?: string;

  @Prop({ index: true })
  occurredAt: Date;

  // Set only when python-agent actually created a Langfuse trace for this
  // call (Langfuse enabled, sampled in, SDK call succeeded) — never
  // fabricated, absent means no trace exists for this row. langfuseTraceUrl
  // is the exact string the Langfuse SDK's own get_trace_url(trace_id=...)
  // returns at write time (langfuse_config.py) — includes the project id,
  // which only the SDK/API can resolve, so this is never reconstructed from
  // parts in NestJS or the frontend. The AI Usage dashboard's "View Trace"
  // button just opens langfuseTraceUrl directly when present.
  @Prop()
  langfuseTraceId?: string;

  @Prop()
  langfuseTraceUrl?: string;

  // Groq's CompletionUsage.completion_tokens_details.reasoning_tokens — a
  // real, typed field on the installed groq==1.6.0 SDK that groq_client.py
  // now reads (see tracing.py). Anthropic rows never set this (no
  // equivalent field exists on that provider's response in this codebase
  // today) — absent there, never guessed.
  @Prop()
  reasoningTokens?: number;
}

export const AgentExecutionSchema = SchemaFactory.createForClass(AgentExecution);
AgentExecutionSchema.index({ organizationId: 1, occurredAt: -1 });
// Hierarchical AI usage analytics (Platform -> Organisation -> User ->
// Request -> Generation, ai-usage-hierarchy.controller.ts) drills by
// organizationId+userId — additive, alongside the existing index above.
// (requestId already gets its own single-field index from its own
// @Prop({ index: true }) above — no second explicit index needed for that.)
AgentExecutionSchema.index({ organizationId: 1, userId: 1, occurredAt: -1 });
