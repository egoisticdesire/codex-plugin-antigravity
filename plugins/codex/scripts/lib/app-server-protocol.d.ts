// Modified from openai/codex-plugin-cc for Google Antigravity.
import type {
  ClientInfo,
  InitializeCapabilities,
  InitializeParams,
  InitializeResponse as RawInitializeResponse,
  ServerNotification
} from "../../.generated/app-server-types/index.js";
import type {
  ConfigReadParams,
  ConfigReadResponse,
  GetAccountParams,
  GetAccountResponse,
  ReviewStartParams,
  ReviewStartResponse,
  ReviewTarget,
  SandboxPolicy,
  Thread,
  ThreadArchiveParams,
  ThreadArchiveResponse,
  ThreadItem,
  ThreadListParams,
  ThreadListResponse,
  ThreadReadParams,
  ThreadReadResponse as RawThreadReadResponse,
  ThreadReadState,
  ThreadReadStateOperation,
  ThreadResumeParams as RawThreadResumeParams,
  ThreadResumeResponse,
  ThreadSetNameParams,
  ThreadSetNameResponse,
  ThreadStartParams as RawThreadStartParams,
  ThreadStartResponse,
  ThreadUnarchiveParams,
  ThreadUnarchiveResponse,
  Turn,
  TurnInterruptParams,
  TurnInterruptResponse,
  TurnStartParams,
  TurnStartResponse,
  UserInput
} from "../../.generated/app-server-types/v2/index.js";

export type {
  ClientInfo,
  InitializeCapabilities,
  InitializeParams,
  ReviewTarget,
  SandboxPolicy,
  Thread,
  ThreadItem,
  ThreadListParams,
  Turn,
  TurnInterruptParams,
  TurnStartParams,
  UserInput
};

export type InitializeResponse = RawInitializeResponse;

export interface BrokerInitializeResponse {
  userAgent: string;
  brokerProtocolVersion?: number;
  capabilities?: {
    experimentalApi?: boolean;
  };
}

export type AppServerInitializeResponse = InitializeResponse | BrokerInitializeResponse;

export type ThreadStartParams = Omit<RawThreadStartParams, "persistExtendedHistory">;
export type ThreadResumeParams = Omit<RawThreadResumeParams, "persistExtendedHistory">;

export interface ThreadReadResponse extends RawThreadReadResponse {
  readState?: ThreadReadState | null;
}

export interface ThreadReadStateUpdateParams {
  threadId: string;
  operation: ThreadReadStateOperation;
  expectedRevision: string;
}

export interface ThreadReadStateUpdateResponse {
  readState: ThreadReadState;
}

export interface CodexAppServerClientOptions {
  env?: NodeJS.ProcessEnv;
  clientInfo?: ClientInfo;
  capabilities?: InitializeCapabilities;
  brokerEndpoint?: string;
  disableBroker?: boolean;
  reuseExistingBroker?: boolean;
  allowDirectFallback?: boolean;
  signal?: AbortSignal | null;
  connectTimeoutMs?: number;
  initializeTimeoutMs?: number;
}

export interface AppServerMethodMap {
  initialize: { params: InitializeParams; result: AppServerInitializeResponse };
  "account/read": { params: GetAccountParams; result: GetAccountResponse };
  "config/read": { params: ConfigReadParams; result: ConfigReadResponse };
  "thread/start": { params: ThreadStartParams; result: ThreadStartResponse };
  "thread/resume": { params: ThreadResumeParams; result: ThreadResumeResponse };
  "thread/name/set": { params: ThreadSetNameParams; result: ThreadSetNameResponse };
  "thread/list": { params: ThreadListParams; result: ThreadListResponse };
  "thread/read": { params: ThreadReadParams; result: ThreadReadResponse };
  "thread/readState/update": { params: ThreadReadStateUpdateParams; result: ThreadReadStateUpdateResponse };
  "thread/archive": { params: ThreadArchiveParams; result: ThreadArchiveResponse };
  "thread/unarchive": { params: ThreadUnarchiveParams; result: ThreadUnarchiveResponse };
  "review/start": { params: ReviewStartParams; result: ReviewStartResponse };
  "turn/start": { params: TurnStartParams; result: TurnStartResponse };
  "turn/interrupt": { params: TurnInterruptParams; result: TurnInterruptResponse };
}

export type AppServerMethod = keyof AppServerMethodMap;
export type AppServerRequestParams<M extends AppServerMethod> = AppServerMethodMap[M]["params"];
export type AppServerResponse<M extends AppServerMethod> = AppServerMethodMap[M]["result"];
export type AppServerNotification = ServerNotification;
export type AppServerNotificationHandler = (message: AppServerNotification) => void;
