// Public API of @ultimat3/ai. Explicit — a wildcard barrel would leak internals an app
// could depend on, and the gateway's guarantees only hold if every call goes through it.

/** Re-exported so an `llm` file needs one import, not two. Same object as schema's. */
export type { Infer } from '@ultimat3/schema';
export { t } from '@ultimat3/schema';
export { agent } from './agent';
export type { AgentCompaction, AgentCompactOption, AgentCompactRule } from './agent-compact-def';
export type {
  AgentAction,
  AgentCheckpoint,
  AgentContinuation,
  AgentRun,
  AgentToolContinuation,
  AgentTranscript,
} from './agent-continue';
export {
  MAX_TRANSCRIPT_CHARS,
  TRANSCRIPT_META,
  TRANSCRIPT_VERSION,
  transcriptOf,
} from './agent-continue';
export type {
  AgentBudget,
  AgentDef,
  AgentModel,
  AgentRunLimits,
  AgentTurn,
  AgentVarsArgs,
} from './agent-def';
export type { AgentParked } from './agent-deferred';
export { parkedOf } from './agent-deferred';
export {
  AgentContextExhaustedError,
  AgentDeadlineError,
  AgentParkedError,
  AgentToolLoopError,
  AgentToolUndeclaredError,
  AgentTranscriptInvalidError,
} from './agent-errors';
export type { AgentBudgetFact, AgentFact } from './agent-facts';
export { describeAgents, resetAgents } from './agent-facts';
export type { AgentJobOptions } from './agent-job';
export { agentJob } from './agent-job';
export { AgentChunk } from './agent-stream';
export type { AgentSystem } from './agent-system';
export type { AgentRunUsage } from './agent-usage';
export {
  AiProviderUnexpectedError,
  LlmToolArgumentsError,
  LlmTruncatedError,
} from './answer-errors';
export type { Billed } from './billed';
export { billedOf } from './billed';
export type {
  BudgetKeys,
  BudgetLedger,
  BudgetLedgerInput,
  BudgetLimits,
  BudgetReport,
  BudgetStore,
  BudgetTake,
  MemoryBudgetStore,
  SpendEstimate,
} from './budget';
export {
  budgetKeysFor,
  currentBudget,
  estimateSpend,
  memoryBudgetStore,
  withBudget,
} from './budget';
export type { ContentRefusal } from './content-errors';
export { AiContentUnsupportedError } from './content-errors';
export { AiContextOverflowError } from './context-overflow';
export { COST_SCALE_DIGITS, costScale, exactCostOf, roundUpCost } from './cost';
export type { EchoProvider, EchoProviderInput } from './echo-provider';
export { echoProvider } from './echo-provider';
export type { Embedder, HashEmbedder, HashEmbedderInput } from './embeddings';
export {
  cosine,
  embedBatched,
  embedOne,
  hashEmbedder,
  normalizeVector,
  wordTokens,
} from './embeddings';
export type { AiErrorCode } from './error-codes';
export { AI_ERROR_CODES, AI_ERROR_TITLES } from './error-codes';
export {
  AgentMaxTurnsError,
  AgentToolUnexposedError,
  AiBudgetExceededError,
  AiProviderUnavailableError,
  AiRequestInvalidError,
  AiTransportError,
  EmbedderDimMismatchError,
  LlmOutputInvalidError,
  LlmRefusedError,
  LlmStreamInvalidError,
  VectorDimMismatchError,
  VectorScopeWidenedError,
} from './errors';
export { AI_ERROR_RETRY } from './errors-retry';
export type { EvalBaseline, Regression } from './eval-baseline';
export { baselinePath, RECORD_ENV, readBaseline, recordingBaselines } from './eval-baseline';
export {
  EvalBaselineMissingError,
  EvalMissingError,
  EvalRecordingError,
  EvalThresholdError,
  EvalToolUndoubledError,
} from './eval-errors';
export type {
  AgentEvalCase,
  AgentEvalInput,
  CaseResult,
  DefineEvalInput,
  Eval,
  EvalCase,
  EvalFact,
  EvalResult,
  EvaluatedAgent,
  PromptEvalInput,
} from './evals';
export { defineEval, describeEvals, promptsWithoutEvals, resetEvals } from './evals';
export type { AiFetch } from './fetch-seam';
export type {
  Gateway,
  GatewayBreakerOption,
  GatewayCache,
  ProviderGatewayInput,
} from './gateway';
export {
  backoffMs,
  DEFAULT_GATEWAY_RETRY,
  isRetryable,
  promptCacheKey,
  providerGateway,
} from './gateway';
export type { HiveDef, HiveSplitArgs } from './hive';
export { hive } from './hive';
export type { HiveMember, HiveMemberError, HiveOutput, HiveResult } from './hive-result';
export type { DeferredToolDef, InProcessToolDef } from './in-process-tool';
export { inProcessTool } from './in-process-tool';
export type { LlmAction, LlmBudget, LlmCall, LlmDef, LlmVarsArgs } from './llm';
export { LlmTextChunk, llm } from './llm';
export type { LlmCache, LlmScopeArgs, LlmSemanticCache } from './llm-cache';
export type { LlmStreamChunk } from './llm-stream';
export type { ModelFallback, ModelFallbackClass } from './model-fallback';
export { MODEL_FALLBACK_ON } from './model-fallback';
export type { ModelSource } from './model-resolve';
export type {
  ContentKind,
  DeclaredReasoning,
  Effort,
  ModelId,
  ModelReasoning,
  ModelSpec,
  ThinkingMode,
} from './models';
export {
  isModelRegistered,
  modelSpec,
  moreCapableThan,
  registeredModels,
  registerModel,
  resetModels,
} from './models';
export type { OpenAiProviderInput } from './openai-provider';
export { openAiProvider } from './openai-provider';
export type { PostgresVectorStore, PostgresVectorStoreInput } from './pg-vector';
export { postgresVectorStore } from './pg-vector';
export type { PgSearchArgs, PgVectorTable } from './pg-vector-sql';
export {
  conditionsSql,
  ddlSql,
  deleteSql,
  searchSql,
} from './pg-vector-sql';
export type { DefinePromptInput, Prompt, PromptVars } from './prompt';
export { definePrompt, describePrompts, promptHash, resetPrompts } from './prompt';
export type {
  CacheWire,
  PromptCacheHint,
  PromptCacheOption,
  PromptCacheRule,
  ProviderCacheRow,
  ProviderPromptCache,
  SystemParts,
  SystemPrompt,
} from './prompt-cache';
export {
  OPENAI_CACHE_KEY_MAX,
  PROMPT_CACHE_RULES,
  promptCacheRule,
  SESSION_KEY_MAX,
  systemText,
} from './prompt-cache';
export { promptFences } from './prompt-fence';
export type {
  AiContentBlock,
  AiMessage,
  AnthropicProvider,
  AnthropicProviderInput,
  CacheCounter,
  GenerateRequest,
  GenerateResult,
  Provider,
  StopDetails,
  StopReason,
  StreamChunk,
  TokenUsage,
} from './provider';
export {
  anthropicProvider,
  costOf,
  estimateCost,
  estimateInputTokens,
  estimateTokens,
  isTruncated,
  messageText,
  parseMessage,
  STREAM_ONLY_MAX_TOKENS,
} from './provider';
export type {
  AnthropicProviderOptions,
  OpenAiProviderOptions,
  ProviderOptions,
} from './provider-options';
export { PROVIDER_OPTION_KEYS } from './provider-options';
export type {
  AssembledContext,
  Chunk,
  ChunkInput,
  Reranker,
  RetrieveInput,
} from './rag';
export { assembleContext, chunkDocument, indexDocument, retrieve } from './rag';
export { assertNoSecrets } from './redaction';
export type { RemoteEmbedder, RemoteEmbedderInput } from './remote-embedder';
export { remoteEmbedder } from './remote-embedder';
export { meteredRun } from './run-meter';
export type { AiRuntimeInput, Redactor, ToolDouble } from './runtime';
export {
  aiEmbedder,
  aiGateway,
  aiRedactor,
  configureAi,
  semanticCacheFor,
} from './runtime';
export type { Sampling } from './sampling';
export type { EvalRun, EvalToolCall, Scorer, ScorerInput } from './scorers';
export {
  calledTool,
  contains,
  exact,
  jsonSchemaValid,
  jsonValid,
  llmJudge,
  numericTolerance,
} from './scorers';
export type {
  ScriptedCall,
  ScriptedProvider,
  ScriptedProviderInput,
  ScriptedTurn,
} from './scripted-provider';
export { AiScriptExhaustedError, scriptedProvider } from './scripted-provider';
export type { AiThinking, AiThinkingBlock } from './thinking-blocks';
export type {
  AgentTool,
  JsonSchema,
  LlmTool,
  LlmToolCall,
  LlmToolResult,
  ProjectableAction,
} from './tools';
export { asProjectableAction, runLlmToolCall, toLlmTool, toLlmTools } from './tools';
export type {
  HybridSearchInput,
  MemoryVectorStore,
  MemoryVectorStoreInput,
  MetadataFilter,
  SearchHit,
  StoredRecord,
  VectorRecord,
  VectorStore,
} from './vector';
export { fuse, memoryVectorStore } from './vector';
export type { VectorScope } from './vector-scope';
export { NO_VECTOR_TENANT, tenantOf, UNSCOPED, VectorUnscopedError } from './vector-scope';
