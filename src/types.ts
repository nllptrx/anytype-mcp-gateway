export type BackendType = "http" | "stdio";

export type HttpBackendConfig = {
  type: "http";
  url: string;
  authorization?: string;
  anytypeApiBaseUrl?: string;
  anytypeApiKey?: string;
};

export type StdioBackendConfig = {
  type: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  anytypeApiBaseUrl?: string;
  anytypeApiKey?: string;
};

export type UserBackendConfig = HttpBackendConfig | StdioBackendConfig;

export type SpaceControlConfig = {
  url: string;
  token: string;
  /** Space ids that cannot be left (typically the user's personal space). */
  protectedSpaceIds?: string[];
};

export type UserConfig = {
  /** Empty when the account signs in only through GitHub. */
  passwordHash: string;
  apiTokenHashes?: string[];
  displayName?: string;
  /**
   * Optional Streamable HTTP MCP URL used to read the live Anytype account
   * profile. Defaults to `backend.url` when the backend is `http`.
   */
  upstreamUrl?: string;
  backend: UserBackendConfig;
  spaceControl?: SpaceControlConfig;
};

export type SpaceInfo = {
  id: string;
  name: string;
  status: string;
  protected: boolean;
};

export type SpaceJoinResult = {
  status: "joined" | "pending";
  spaceId: string | null;
  message: string;
};

export type AdminConfig = {
  username: string;
  passwordHash: string;
};

export type GithubConfig = {
  clientId: string;
  clientSecret: string;
  /** Lowercased GitHub logins that are always admins and cannot be demoted from the UI. */
  bootstrapAdmins: string[];
  /** Optional GitHub numeric ids pinned for bootstrap admins (`login:id` in GITHUB_BOOTSTRAP_ADMINS). */
  bootstrapAdminIds: Record<string, string>;
  /** Offer every config.users key once as an enabled same-named GitHub login. */
  seedUsers: boolean;
  /** Keep the username/password forms next to "Continue with GitHub". */
  allowPasswordFallback: boolean;
  authorizeUrl: string;
  tokenUrl: string;
  apiBaseUrl: string;
  timeoutMs: number;
};

export type AppConfig = {
  listen: {
    host: string;
    port: number;
  };
  publicBaseUrl: string;
  /** RFC 9728 resource_name advertised to MCP clients. */
  resourceName: string;
  allowedOrigins: string[];
  dataDir: string;
  auditLogPath: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  mcpSessionTtlSeconds: number;
  adminSessionTtlSeconds: number;
  mcpProtocolVersions: string[];
  defaultMcpProtocolVersion: string;
  maxJsonBodyBytes: number;
  maxUploadBytes: number;
  trustProxy: boolean;
  oauth: {
    allowUnregisteredLoopbackClients: boolean;
    authorizationCodeTtlSeconds: number;
  };
  admin: AdminConfig;
  users: Record<string, UserConfig>;
  /** GitHub sign-in; null when GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET are unset or disabled. */
  github: GithubConfig | null;
};

export type JsonRpcId = string | number | null;

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
};

export type JsonRpcNotification = {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
};

export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export type AuthSessionKind = "login" | "oauth" | "api_token";

export type AuthSession = {
  id: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
  userAgent: string | null;
  ip: string | null;
  kind: AuthSessionKind;
};

export type IssuedTokens = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  tokenType: "Bearer";
  sessionId: string;
};

export type BotProfileNameSource = "custom" | "anytype" | "default";
export type BotProfileIconSource = "upload" | "anytype" | "default";

export type BotProfile = {
  userId: string;
  name: string;
  /** True when the user saved a local name override in BotProfileStore. */
  nameCustom: boolean;
  nameSource: BotProfileNameSource;
  iconRelativePath: string | null;
  iconMime: string | null;
  iconSource: BotProfileIconSource;
  updatedAt: number;
  anytypeSync: {
    attempted: boolean;
    synced: boolean;
    note: string;
  };
};

export type EventRecord = {
  id: number;
  ts: number;
  userId: string | null;
  sessionId: string | null;
  mcpSessionId: string | null;
  type: string;
  actionClass: "read" | "write" | "auth" | "other";
  method: string | null;
  toolName: string | null;
  spaceId: string | null;
  spaces: string[] | null;
  status: string | null;
  latencyMs: number | null;
  ip: string | null;
  detail: string | null;
};
