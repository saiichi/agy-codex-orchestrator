/**
 * Focused TypeScript wire types for OpenAI `codex app-server` JSON-RPC 2.0 protocol
 * (aligned with codex-cli 0.177+ / 0.180.0-alpha.5).
 */

export type JsonRpcId = number | string;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type AskForApproval = "untrusted" | "on-request" | "never";
export type ApprovalsReviewer = "user" | "auto_review" | "guardian_subagent";

export interface InitializeParams {
  clientInfo: {
    name: string;
    title?: string | null;
    version: string;
  };
  capabilities?: {
    experimentalApi?: boolean;
    optOutNotificationMethods?: string[] | null;
  } | null;
}

export interface InitializeResponse {
  userAgent: string;
  codexHome?: string;
  platformFamily?: string;
  platformOs?: string;
}

export interface ProjectRoot {
  path: string;
}

export interface Project {
  id: string;
  name: string;
  roots: ProjectRoot[];
  metadata?: Record<string, string>;
  createdAt?: number;
  updatedAt?: number;
  recencyAt?: number | null;
}

export interface ProjectListParams {
  cursor?: string | null;
  limit?: number | null;
}

export interface ProjectListResponse {
  data: Project[];
  nextCursor?: string | null;
}

export interface ProjectCreateParams {
  name: string;
  roots: ProjectRoot[];
  metadata?: Record<string, string> | null;
  idempotencyKey: string;
}

export interface ProjectCreateResponse {
  project?: Project;
  id?: string;
  name?: string;
  roots?: ProjectRoot[];
}

export interface CodexThread {
  id: string;
  name?: string | null;
  preview?: string;
  cwd?: string;
  projectId?: string | null;
  source?: unknown;
  threadSource?: string | null;
  createdAt?: number;
  updatedAt?: number;
  archived?: boolean;
  turns?: CodexTurn[];
}

export interface CodexTurn {
  id: string;
  status?: string;
  items?: CodexThreadItem[];
  error?: { message?: string; codexErrorInfo?: unknown } | null;
}

export interface CodexThreadItem {
  type: string;
  id: string;
  text?: string;
  phase?: string | null;
  command?: string;
  cwd?: string;
  status?: string;
  exitCode?: number | null;
  aggregatedOutput?: string | null;
  durationMs?: number | null;
  changes?: Array<{ path?: string; kind?: string; diff?: string }>;
  content?: Array<{ type: string; text?: string }>;
  review?: string;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
}

export interface ThreadStartParams {
  cwd?: string | null;
  projectId?: string | null;
  model?: string | null;
  sandbox?: SandboxMode | null;
  approvalPolicy?: AskForApproval | null;
  approvalsReviewer?: ApprovalsReviewer | null;
  developerInstructions?: string | null;
  baseInstructions?: string | null;
  threadSource?: string | null;
  ephemeral?: boolean | null;
  runtimeWorkspaceRoots?: string[] | null;
}

export interface ThreadStartResponse {
  thread: CodexThread;
}

export interface ThreadResumeParams {
  threadId: string;
  cwd?: string | null;
  model?: string | null;
  sandbox?: SandboxMode | null;
  approvalPolicy?: AskForApproval | null;
  approvalsReviewer?: ApprovalsReviewer | null;
  developerInstructions?: string | null;
}

export interface ThreadResumeResponse {
  thread: CodexThread;
}

export interface ThreadReadParams {
  threadId: string;
  includeTurns?: boolean;
}

export interface ThreadReadResponse {
  thread: CodexThread;
}

export interface ThreadTurnsListParams {
  threadId: string;
  cursor?: string | null;
  limit?: number | null;
  sortDirection?: "asc" | "desc" | null;
}

export interface ThreadTurnsListResponse {
  data?: CodexTurn[];
  turns?: CodexTurn[];
  nextCursor?: string | null;
}

export interface ThreadItemsListParams {
  threadId: string;
  turnId?: string | null;
  cursor?: unknown;
  limit?: number | null;
  sortDirection?: "asc" | "desc" | null;
}

export interface ThreadItemsListResponse {
  data?: CodexThreadItem[];
  items?: CodexThreadItem[];
  nextCursor?: unknown;
}

export interface ThreadListParams {
  cwd?: string | string[] | null;
  archived?: boolean | null;
  limit?: number | null;
  cursor?: string | null;
  sourceKinds?: string[] | null;
}

export interface ThreadListResponse {
  data: CodexThread[];
  nextCursor?: string | null;
}

export interface ThreadSetNameParams {
  threadId: string;
  name: string;
}

export interface ThreadMetadataUpdateParams {
  threadId: string;
  projectId?: string | null;
}

export interface ThreadUnsubscribeParams {
  threadId: string;
}

export interface ThreadUnsubscribeResponse {
  status: string;
}

export type UserInput =
  | { type: "text"; text: string }
  | { type: "localImage"; path: string };

export interface TurnStartParams {
  threadId: string;
  input: UserInput[];
  cwd?: string | null;
  model?: string | null;
  effort?: string | null;
  summary?: "auto" | "concise" | "detailed" | "none" | null;
  approvalPolicy?: AskForApproval | null;
  approvalsReviewer?: ApprovalsReviewer | null;
  outputSchema?: Record<string, unknown> | null;
}

export interface TurnStartResponse {
  turn: CodexTurn;
}

export interface TurnSteerParams {
  threadId: string;
  expectedTurnId: string;
  input: UserInput[];
}

export interface TurnSteerResponse {
  turnId?: string;
}

export interface TurnInterruptParams {
  threadId: string;
  turnId?: string | null;
}

export type ReviewTarget =
  | { type: "uncommittedChanges" }
  | { type: "baseBranch"; branch: string }
  | { type: "commit"; sha: string; title?: string | null }
  | { type: "custom"; instructions: string };

export interface ReviewStartParams {
  threadId: string;
  target: ReviewTarget;
  delivery?: "inline" | null;
}

export interface ReviewStartResponse {
  turn: CodexTurn;
  reviewThreadId: string;
}

export interface CommandApprovalParams {
  kind?: string;
  threadId: string;
  turnId: string;
  itemId: string;
  approvalId?: string | null;
  command?: string | null;
  cwd?: string | null;
  reason?: string | null;
}

export interface FileChangeApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  reason?: string | null;
  grantRoot?: string | null;
}

export type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";
