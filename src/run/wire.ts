/**
 * The shapes of what Codex's app-server sends, as far as this plugin reads them (Codex CLI 0.172.0).
 * Written by hand for the fields used here; they are declarations only. Every field is optional:
 * the code reads each one defensively (another Codex version may leave it out or change it), so these
 * types say what a field holds when it is there, not that it is there.
 */

// ---------------------------------------------------------------------------
// Items and turns

export interface WireContent {
  type?: string;
  text?: string;
  path?: string;
  name?: string;
}

export interface WireFileChange {
  path?: string;
  kind?: { type?: string; move_path?: string | null };
  diff?: string;
}

/** A thread item. One shape for every `type`; each type fills its own fields. */
export interface WireItem {
  type?: string;
  id?: string;
  // commandExecution
  source?: string;
  command?: string;
  status?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  // fileChange
  changes?: WireFileChange[];
  // mcpToolCall, dynamicToolCall, collabAgentToolCall
  server?: string;
  tool?: string;
  arguments?: unknown;
  error?: { message?: string } | null;
  result?: { content?: WireContent[] } | null;
  success?: boolean | null;
  contentItems?: WireContent[] | null;
  prompt?: string | null;
  // webSearch, imageView
  query?: string;
  path?: string;
  // agentMessage, exitedReviewMode, userMessage
  text?: string;
  review?: string;
  content?: WireContent[];
}

export interface WireTurnError {
  message?: string;
  additionalDetails?: string | null;
  codexErrorInfo?: unknown;
}

export interface WireTurn {
  id?: string;
  status?: string;
  items?: WireItem[];
  error?: WireTurnError | null;
  /** Seconds since the epoch. */
  startedAt?: number | null;
  completedAt?: number | null;
}

export interface WireRateWindow {
  usedPercent?: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

export interface WireRateLimits {
  primary?: WireRateWindow | null;
  secondary?: WireRateWindow | null;
  planType?: string | null;
}

interface WireTokenCounts {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
}

// ---------------------------------------------------------------------------
// Notifications and server requests (the params of every method this plugin handles)

export interface WireNotification {
  turn?: WireTurn;
  turnId?: string;
  itemId?: string;
  item?: WireItem;
  delta?: string;
  tokenUsage?: { last?: WireTokenCounts; total?: WireTokenCounts; modelContextWindow?: number | null };
  diff?: string;
  error?: { message?: string; codexErrorInfo?: unknown };
  willRetry?: boolean;
  rateLimits?: WireRateLimits;
  summary?: string;
  details?: string | null;
}

export interface WireQuestion {
  id?: string;
  header?: string;
  question?: string;
  isOther?: boolean;
  isSecret?: boolean;
  options?: Array<{ label?: string; description?: string }> | null;
}

export interface WireServerRequest {
  itemId?: string;
  turnId?: string;
  command?: string;
  commandActions?: Array<{ command?: unknown }>;
  networkApprovalContext?: { host?: string; protocol?: string } | null;
  cwd?: string;
  reason?: string | null;
  proposedExecpolicyAmendment?: unknown[] | null;
  grantRoot?: string | null;
  permissions?: { network?: unknown; fileSystem?: unknown } | null;
  questions?: WireQuestion[];
}

// ---------------------------------------------------------------------------
// Results of requests

export interface InitializeResult {
  userAgent?: string;
  codexHome?: string;
  platformOs?: string;
}

export interface AccountReadResult {
  account?: { type?: string; planType?: string | null } | null;
  requiresOpenaiAuth?: boolean;
}

export interface ThreadLoadResult {
  thread?: { id?: string };
  model?: string;
  activePermissionProfile?: unknown;
}

export interface TurnStartResult {
  turn?: { id?: string };
}

export interface ThreadListResult {
  data?: Array<{ id?: string; originator?: string; createdAt?: number; name?: string | null; preview?: string }>;
}

export interface ThreadReadResult {
  thread?: { turns?: WireTurn[] };
}

export interface ConfigReadResult {
  config?: Record<string, unknown>;
  layers?: Array<{ name?: unknown; source?: unknown; config?: Record<string, unknown> | null }>;
}

export interface ConfigRequirementsResult {
  requirements?: Record<string, unknown> | null;
}

export interface PermissionProfileListResult {
  data?: Array<{ id?: string }>;
}

export interface RateLimitsResult {
  rateLimits?: WireRateLimits | null;
}

export interface GoalResult {
  goal?: { objective?: string; status?: string } | null;
}

export interface McpStatusResult {
  data?: Array<{ name?: string; runtimeStatus?: string; authStatus?: string; tools?: Record<string, unknown> | null }>;
}

export interface PluginInstalledResult {
  marketplaces?: Array<{ plugins?: Array<{ id?: string; name?: string; enabled?: boolean }> }>;
}

export interface AppListResult {
  data?: Array<{ id?: string; name?: string; isEnabled?: boolean }>;
}

export interface HooksListResult {
  data?: Array<{ hooks?: Array<{ eventName?: string; command?: string; sourcePath?: string; handlerType?: string; enabled?: boolean }> }>;
}

export interface ExperimentalFeatureListResult {
  data?: Array<{ name?: string; stage?: string; enabled?: boolean; defaultEnabled?: boolean; displayName?: string | null }>;
  nextCursor?: string | null;
}

export interface ExternalAgentConfigResult {
  items?: Array<{ itemType?: string; description?: string }>;
}

export interface SkillsListResult {
  data?: Array<{ skills?: Array<{ name?: string; enabled?: boolean; shortDescription?: string | null; description?: string; path?: string }> }>;
}

export interface ModelListResult {
  data?: Array<{
    id?: string;
    model?: string;
    displayName?: string;
    isDefault?: boolean;
    hidden?: boolean;
    supportedReasoningEfforts?: Array<{ reasoningEffort?: string }>;
    serviceTiers?: Array<{ id?: unknown; name?: string }>;
  }>;
  nextCursor?: string | null;
}
