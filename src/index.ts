/**
 * Native Oh My Pi extension for Linear.
 *
 * Credentials live under the host agent dir (never under cwd). The selected connection and the
 * activated tools are persisted as `linear-state` entries. The author of every outbound call
 * is the host-provided `ctx.agent` identity (OMP >= 18.20.0); `actor=app` connections attribute a
 * subagent's mutations to its display name via `createAsUser` and send none for the main agent,
 * so Linear shows the application itself.
 */
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { validateToolArguments } from "@oh-my-pi/pi-ai";
import { type Settings, findScopedSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgToolsApproval, cfgToolsApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/settings";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ExtensionFactory,
	getAgentDir,
} from "@oh-my-pi/pi-coding-agent";
import { rawApproval, typedApproval } from "./approval";
import { type AppCredentials, appAccessToken, cachedAppAccessToken, forgetAppAccessToken, readAppCredentialsFile } from "./auth/app-credentials";
import { OAUTH_DEFAULTS, ensureFreshAccessToken, loginOAuth, revokeToken } from "./auth/oauth";
import { CREDENTIAL_ACCESS_REASON, credentialSpellings, readsCredentials } from "./auth/guard";
import { readApiKeyFile } from "./auth/key-file";
import { type Actor, type Connection, type ConnectionSummary, type CredentialStore, createCredentialStore, authHeadersFor } from "./auth/store";
import { type SearchDoc, type SearchIndex, createSearchIndex, search, tokenize } from "./catalog/search";
import { type LinearClient, type LinearOutcome, type LinearResult, createLinearClient, safeMessage } from "./client/graphql";
import { type Author, resolveAuthor } from "./identity/actor";
import { attributeTypedArgs, attributionTargets } from "./identity/attribution";
import { ergonomicOps } from "./ops/index";
import { encodeOutput } from "./output/encode";
import { type ResolvedOAuth, readLinearSettings, resolveOAuth } from "./settings";
import { type OperationDescriptor, composeOperation, describe, getSchema, loadCatalog } from "./schema/catalog";
import { type UnpinnedNames, classifyRawDocument, injectCreateAsUser, mutationPayloadRoots } from "./schema/raw";
import { type LinearSessionState, emptyState, persistState, restoreState } from "./state";

export const LINEAR_ENDPOINT = "https://api.linear.app/graphql";

/**
 * Where the connection of a call comes from: /linear-use, `linear.defaultConnection`,
 * `linear.appCredentialsFile` or `linear.apiKeyFile`.
 */
type ConnectionSource = "session" | "default" | "app-file" | "file";

/** In-memory connection built from `linear.apiKeyFile`; it is never written to the store. */
const API_KEY_FILE_CONNECTION = { id: "api-key-file", kind: "api_key", label: "API key file", actor: "user", workspace: null } as const;

/**
 * In-memory actor=app connection built from `linear.appCredentialsFile`: a `client_credentials`
 * token per process, never written to the store.
 */
interface AppCredentialsConnection {
 id: "app-credentials";
 kind: "app_credentials";
 label: string;
 actor: "app";
 workspace: null;
 createdAt: string;
 secret: AppCredentials;
}

type CallConnection = Connection | AppCredentialsConnection;

/** Always-visible Linear tool that finds and activates the others. */
export const SEARCH_TOOL = "linear_tool_search";

/** Raw GraphQL: the fallback for what no typed or ergonomic tool covers. */
export const RAW_TOOL = "linear_graphql";

/** Tools that are always active: the search and the ergonomic ops not marked `onDemand`. Activation never removes them. */
export const ALWAYS_ACTIVE: ReadonlySet<string> = new Set([
 SEARCH_TOOL,
 ...ergonomicOps.filter(op => !op.onDemand).map(op => op.name),
]);

/** Activated tools a session keeps at once; activating one more removes the oldest. */
export const MAX_ACTIVE = 6;

/** Utility tools; activatable like every typed operation. */
export const UTILITY_TOOLS = ["linear_schema_help", RAW_TOOL, "linear_connections"] as const;

export interface LinearExtensionOptions {
 /** Host agent directory; the credential store lives at `<agentDir>/linear/connections.json`. */
 agentDir?: string;
 endpoint?: string;
 fetchImpl?: typeof fetch;
 openUrl?: (url: string) => Promise<void>;
 /**
  * Test seam: when `false`, activation validates the name but never calls `setActiveTools`.
  * Lets a test prove its activation assertions can fail.
  */
 activation?: boolean;
 /**
  * Test seam: when `false`, `actor=app` connections send mutations without `createAsUser`.
  * Lets a test prove its attribution assertions can fail.
  */
 attribution?: boolean;
}

const UTILITY_SEARCH_TEXT: Record<(typeof UTILITY_TOOLS)[number], string> = {
 linear_schema_help: "Schema help for Linear operations and arguments.",
 linear_graphql: "Fallback only: run a raw custom GraphQL document when no ergonomic or typed tool fits.",
 linear_connections: "List Linear connections, the selected one and the session author.",
};

const ERGONOMIC_SEARCH_TEXT: Record<string, string> = {
 linear_issue_create: "Create a Linear issue. Aliases: new issue, create ticket.",
 linear_issue_update: "Update a Linear issue: edit, rename.",
 linear_issue_transition: "Transition a Linear issue to another workflow state, done.",
 linear_issue_get: "Get a Linear issue by identifier ENG-123 or UUID with comments and relations.",
 linear_issue_comment_add: "Add a comment to a Linear issue, reply.",
 linear_issue_relation_add: "Add a relation between Linear issues: blocks, related.",
 linear_issue_search: "Search or list Linear issues: assignee me, project, state types, stale issues not updated in N days.",
 linear_issue_link_add: "Attach a URL link (PR, doc) to a Linear issue.",
 linear_project_create: "Create a Linear project.",
 linear_project_update: "Update a Linear project.",
 linear_project_get: "Get a Linear project with milestones.",
 linear_project_status_post: "Post a project status update with health onTrack atRisk offTrack.",
 linear_milestone_create: "Create a Linear project milestone.",
 linear_milestone_update: "Update a Linear project milestone.",
 linear_document_create: "Create a Linear document in a project or issue.",
 linear_document_update: "Update a Linear document title or content.",
 linear_document_get: "Get a Linear document by id, slug or title.",
 linear_team_get: "Get a Linear team: workflow states, labels, members.",
 linear_agent_session_start: "Start a Linear agent session on an issue or comment to show agent work progress.",
 linear_agent_session_get: "Get a Linear agent session: status, plan, activities.",
 linear_agent_session_list: "List Linear agent sessions with status.",
 linear_agent_activity_add: "Add an agent activity to a Linear agent session: thought, action, response, elicitation, error, progress.",
 linear_agent_session_update: "Update a Linear agent session: summary, plan checklist, external links, pull request.",
};

/** The host injects and strips its own intent field (`i`); tool schemas declare only real arguments. */
function objectSchema(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
 return { type: "object", properties, required, additionalProperties: false };
}

/** Catalog schemas carry an `i` property; the host owns that field, so it is removed before registration. */
function withoutIntent(schema: Record<string, unknown>): Record<string, unknown> {
 const properties = schema.properties as Record<string, unknown> | undefined;
 if (!properties || !("i" in properties)) return schema;
 const { i: _intent, ...rest } = properties;
 const required = Array.isArray(schema.required) ? (schema.required as string[]).filter(name => name !== "i") : undefined;
 return { ...schema, properties: rest, ...(required ? { required } : {}) };
}

function text(value: string, details?: unknown, isError = false) {
 return { content: [{ type: "text" as const, text: value }], details, isError };
}

let searchIndexCache: SearchIndex | undefined;

function searchIndex(catalog: OperationDescriptor[]): SearchIndex {
 if (!searchIndexCache) {
  const docs: SearchDoc[] = [
   ...catalog.map(d => ({ tool: d.tool, kind: d.kind, root: d.root, text: `${d.description} ${d.argNames.join(" ")}` })),
   ...ergonomicOps.map(op => ({
    tool: op.name,
    kind: "Ergonomic",
    root: op.name.replace(/^linear_/, ""),
    text: ERGONOMIC_SEARCH_TEXT[op.name] ?? op.description,
   })),
   ...UTILITY_TOOLS.map(tool => ({ tool, kind: "Utility", root: tool.replace(/^linear_/, ""), text: UTILITY_SEARCH_TEXT[tool] })),
  ];
  searchIndexCache = createSearchIndex(docs);
 }
 return searchIndexCache;
}

/** OAuth client from the session settings (`linear.oauth`) and environment; never fabricated. */
function oauthFor(cwd: string): ResolvedOAuth {
 return resolveOAuth(readLinearSettings(cwd).oauth);
}

const OUTCOME_TEXT: Record<LinearOutcome, string> = {
 not_sent: "no request was sent; retrying is safe",
 rejected: "the server refused the request; nothing was applied",
 unknown: "the request was sent but no trustworthy response arrived",
 completed: "completed",
};

/** `mutation` selects the wording: an unknown-outcome mutation may already have been applied. */
function describeFailure(result: Extract<LinearResult, { ok: false }>, mutation: boolean): string {
 const lines = [
  `Linear request failed (${result.kind}${result.status !== null ? ` HTTP ${result.status}` : ""}): ${result.message}`,
  `Outcome ${result.outcome}: ${OUTCOME_TEXT[result.outcome]}.`,
 ];
 if (mutation && result.outcome === "unknown") {
  lines.push("The mutation outcome is UNKNOWN — it may already have been applied. Do not repeat it blindly; query Linear to verify first.");
 }
 for (const error of result.errors ?? []) lines.push(`- ${error.message}${error.path ? ` at ${JSON.stringify(error.path)}` : ""}`);
 if (result.retryAfterMs !== null) lines.push(`Retry after ${result.retryAfterMs}ms.`);
 return lines.join("\n");
}

function mutationReportedFailure(data: unknown, responseKey: string): boolean {
 if (!data || typeof data !== "object" || !(responseKey in data)) return false;
 const payload: unknown = (data as Record<string, unknown>)[responseKey];
 return !!payload && typeof payload === "object" && "success" in payload && payload.success === false;
}

function describeUnpinned(unpinned: UnpinnedNames): string {
 const buckets = (Object.keys(unpinned) as (keyof UnpinnedNames)[])
  .filter(key => unpinned[key].length > 0)
  .map(key => `${key}: ${unpinned[key].join(", ")}`);
 return `Validation unknown: the document uses names the pinned schema does not know (sent anyway; the server decides): ${buckets.join("; ")}`;
}

/**
 * Renders a completed request. `mutationKeys` are the response keys whose payload must not report
 * `success:false` (empty for queries); `unpinned` is non-null when the pinned schema could not fully
 * validate the document.
 */
function renderResult(result: LinearResult, mutationKeys: readonly string[], unpinned: UnpinnedNames | null = null) {
 if (!result.ok) throw new Error(describeFailure(result, mutationKeys.length > 0));
 const failed = mutationKeys.filter(key => mutationReportedFailure(result.data, key));
 if (failed.length > 0) throw new Error(`Linear mutation ${failed.join(", ")} reported success=false`);
 const encoded = encodeOutput(result.data);
 const notes: string[] = [];
 if (unpinned) notes.push(describeUnpinned(unpinned));
 if (result.partialErrors) {
  notes.push(`Partial errors (data below is incomplete):\n${result.partialErrors.map(e => `- ${e.message}${e.path ? ` at ${JSON.stringify(e.path)}` : ""}`).join("\n")}`);
 }
 if (result.rateLimit.remaining !== null) notes.push(`Rate limit: ${result.rateLimit.remaining} requests remaining`);
 const body = notes.length > 0 ? `${notes.join("\n")}\n\n${encoded.text}` : encoded.text;
 return text(body, {
  format: encoded.format,
  shape: encoded.shape,
  bytes: encoded.bytes,
  outcome: result.outcome,
  rateLimit: result.rateLimit,
  partialErrors: result.partialErrors,
  validation: unpinned ? "unknown" : "pinned",
  unpinned,
 });
}

/** Everything an outbound call needs, resolved per call and never cached across sessions. */
interface OutboundCall {
 connection: CallConnection;
 client: LinearClient;
 author: Author;
 actor: Actor;
}

export function createLinearExtension(options: LinearExtensionOptions = {}): ExtensionFactory {
 const catalog = loadCatalog();
 const fetchImpl = options.fetchImpl ?? fetch;
 const activationEnabled = options.activation !== false;
 const attributionEnabled = options.attribution !== false;
 const index = searchIndex(catalog);
 const targets = attributionTargets(getSchema());
 const operations = new Map(catalog.map(d => [d.tool, d]));
 const routes = { Query: "linear_query", Mutation: "linear_mutation" } as const;
 const direct = [...UTILITY_TOOLS, ...ergonomicOps.filter(op => op.onDemand).map(op => op.name)];
 const fixed = [...direct, ...Object.values(routes)];
 const activatable = new Set([...direct, ...operations.keys()]);
 const managed = new Set([...activatable, ...Object.values(routes)]);

 return (pi: ExtensionAPI) => {
  const storeFile = path.join(options.agentDir ?? getAgentDir(), "linear", "connections.json");
  const store: CredentialStore = createCredentialStore(storeFile);
  let state: LinearSessionState = emptyState();
  let activationChain: Promise<unknown> = Promise.resolve();
  let fixedCatalog = false;
  let settings: Settings | undefined;

  /**
   * The connection for this call: the session choice (/linear-use), then `linear.defaultConnection`,
   * then `linear.appCredentialsFile`, then `linear.apiKeyFile`. The files are read on every call and
   * their values are never stored or persisted.
   */
  function resolveConnection(cwd: string): { connection: CallConnection; source: ConnectionSource } {
   if (state.connectionId) {
    const connection = store.get(state.connectionId);
    if (!connection) {
     throw new Error(`Selected Linear connection "${state.connectionId}" no longer exists; run /linear-use <id>.`);
    }
    return { connection, source: "session" };
   }
   const settings = readLinearSettings(cwd);
   if (settings.defaultConnection) {
    const connection = store.get(settings.defaultConnection);
    if (!connection) {
     throw new Error(`linear.defaultConnection "${settings.defaultConnection}" is not a stored connection; fix the setting or run /linear-use <id>.`);
    }
    return { connection, source: "default" };
   }
   if (settings.appCredentialsFile) {
    return {
     connection: {
      id: "app-credentials",
      kind: "app_credentials",
      label: "App credentials file",
      actor: "app",
      workspace: null,
      createdAt: new Date().toISOString(),
      secret: readAppCredentialsFile(settings.appCredentialsFile),
     },
     source: "app-file",
    };
   }
   if (settings.apiKeyFile) {
    const apiKey = readApiKeyFile(settings.apiKeyFile);
    return {
     connection: { ...API_KEY_FILE_CONNECTION, createdAt: new Date().toISOString(), secret: { apiKey } },
     source: "file",
    };
   }
   throw new Error(
    "No Linear connection selected. Set linear.appCredentialsFile or linear.apiKeyFile in the OMP settings, or run /linear-login (OAuth) or /linear-key (API key), then /linear-use <id>.",
   );
  }

  /** Token endpoint of `client_credentials` requests: `linear.oauth.tokenUrl` (user config only) or Linear's. */
  function tokenUrlFor(cwd: string): string {
   return readLinearSettings(cwd).oauth.tokenUrl ?? OAUTH_DEFAULTS.tokenUrl;
  }

  function clientFor(connection: CallConnection, cwd: string): LinearClient {
   return createLinearClient({
    endpoint: options.endpoint ?? readLinearSettings(cwd).endpoint ?? LINEAR_ENDPOINT,
    fetchImpl,
    getAuthHeaders: async () => {
     if (connection.kind === "app_credentials") {
      return { authorization: `Bearer ${await appAccessToken(connection.secret, tokenUrlFor(cwd), fetchImpl)}` };
     }
     if (connection.kind !== "oauth") return authHeadersFor(connection);
     const oauth = oauthFor(cwd);
     if ("missing" in oauth) return authHeadersFor(connection);
     return authHeadersFor(await ensureFreshAccessToken(oauth.cfg, store, connection.id, fetchImpl));
    },
    knownSecrets: () =>
     connection.kind === "app_credentials"
      ? appCredentialsSecrets(connection.secret, cwd)
      : connectionSecrets(store.get(connection.id) ?? connection, cwd),
    onAuthRejected:
     connection.kind === "app_credentials"
      ? sent => {
         const token = sent.authorization?.replace(/^Bearer /, "");
         if (token) forgetAppAccessToken(connection.secret, tokenUrlFor(cwd), token);
        }
      : undefined,
   });
  }

  /** Client secret and the cached app token, for scrubbing error text. */
  function appCredentialsSecrets(credentials: AppCredentials, cwd: string): string[] {
   let token: string | null = null;
   try {
    token = cachedAppAccessToken(credentials, tokenUrlFor(cwd));
   } catch {
    // Invalid settings: scrub the client secret that is known.
   }
   return [credentials.clientSecret, token].filter((value): value is string => !!value);
  }

  /** Every credential value tied to `connection`, for scrubbing error text. */
  function connectionSecrets(connection: Connection, cwd: string): string[] {
   if (connection.kind === "api_key") return [connection.secret.apiKey];
   let clientSecret: string | null = null;
   try {
    const oauth = oauthFor(cwd);
    if (!("missing" in oauth)) clientSecret = oauth.cfg.clientSecret;
   } catch {
    // Invalid OAuth settings: scrub the token values that are known.
   }
   return [connection.secret.accessToken, connection.secret.refreshToken, clientSecret].filter((value): value is string => !!value);
  }

  /** Fails before any HTTP when the host gives no agent identity or no connection is available. */
  function openCall(ctx: ExtensionContext): OutboundCall {
   const author = resolveAuthor(ctx.agent);
   const { connection } = resolveConnection(ctx.cwd);
   return { connection, client: clientFor(connection, ctx.cwd), author, actor: connection.actor };
  }

  /** Secret-free view of the connection the next call would use, or why there is none. */
  function effectiveConnection(cwd: string): { id: string; kind: string; actor: Actor; label: string; source: ConnectionSource } | { error: string } {
   try {
    const { connection, source } = resolveConnection(cwd);
    return { id: connection.id, kind: connection.kind, actor: connection.actor, label: connection.label, source };
   } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
   }
  }

  function attributes(call: OutboundCall): boolean {
   return call.actor === "app" && attributionEnabled;
  }

  /** Serialized: concurrent activations apply in call order and never interleave `setActiveTools`. */
  function activate(name: string): Promise<{ activated: string | null; evicted: string[]; alwaysActive?: true }> {
   const run = activationChain.then(async () => {
    if (ALWAYS_ACTIVE.has(name)) return { activated: null, evicted: [], alwaysActive: true as const };
    if (!activatable.has(name)) throw new Error(`Unknown Linear tool "${name}"; use linear_tool_search to find exact names`);
    if (!activationEnabled) return { activated: null, evicted: [] };
    // Re-activating a tool makes it the newest; the oldest leave once the set is full.
    const next = [...state.activeOperations.filter(tool => tool !== name), name];
    const working = next.slice(-MAX_ACTIVE);
    const evicted = next.slice(0, next.length - working.length);
    await pi.setActiveTools([...new Set([...pi.getActiveTools().filter(tool => !activatable.has(tool)), ...working])]);
    state = { ...state, activeOperations: working };
    persistState(pi, state);
    return { activated: name, evicted };
   });
   activationChain = run.catch(() => undefined);
   return run;
  }

  function select(connectionId: string | null): void {
   state = { ...state, connectionId };
   persistState(pi, state);
  }

  async function onSessionOpen(ctx: ExtensionContext): Promise<void> {
   state = restoreState(ctx.sessionManager);
   try {
    state = { ...state, actor: resolveAuthor(ctx.agent) };
   } catch {
    state = { ...state, actor: null };
   }
   const restored = state.activeOperations.filter(tool => activatable.has(tool)).slice(-MAX_ACTIVE);
   state = { ...state, activeOperations: restored };
   await syncCatalog(ctx, true);
  }

  async function syncCatalog(ctx: ExtensionContext, restore = false): Promise<void> {
   const native = ctx.model?.provider === "antigravity-cli";
   if (!activationEnabled || (!restore && native === fixedCatalog)) return;
   const active = pi.getActiveTools();
   const enabled = active.includes(SEARCH_TOOL);
   const next = !enabled ? [] : native ? fixed : state.activeOperations;
   if (next.some(name => !active.includes(name)) || active.some(name => managed.has(name) && !next.includes(name))) {
    await pi.setActiveTools([...active.filter(name => !managed.has(name)), ...next]);
   }
   fixedCatalog = native && enabled;
   settings = fixedCatalog ? findScopedSettings(ctx.cwd) : undefined;
  }

  pi.on("session_start", async (_event, ctx) => onSessionOpen(ctx));
  pi.on("session_switch", async (_event, ctx) => onSessionOpen(ctx));
  pi.on("before_agent_start", async (_event, ctx) => syncCatalog(ctx));
  pi.on("tool_call", async (event, ctx) => {
   let named: string[];
   try {
    const settings = readLinearSettings(ctx.cwd);
    named = [settings.appCredentialsFile, settings.apiKeyFile].filter((file): file is string => !!file);
   } catch {
    named = [];
   }
   if (readsCredentials(event.toolName, event.input, credentialSpellings(named, [storeFile]))) {
    return { block: true, reason: CREDENTIAL_ACCESS_REASON };
   }
  });

  pi.registerTool({
   name: SEARCH_TOOL,
   label: "Linear tool search",
   description:
    "Search Linear operations by query. Prefer the standard linear_* tools. Pass activate with an exact name. With linear_query and linear_mutation, this returns the route and argument schema. Otherwise it activates the tool.",
   parameters: {
    type: "object",
    properties: {
     query: { type: "string", minLength: 1 },
     limit: { type: "integer", minimum: 1, maximum: 25, default: 5 },
     activate: { type: "string", minLength: 1 },
    },
    additionalProperties: false,
   } as never,
   loadMode: "essential",
   approval: "read",
   async execute(_id, params) {
    const { query, limit, activate: toActivate } = params as { query?: string; limit?: number; activate?: string };
    if (!query && !toActivate) throw new Error("linear_tool_search needs `query` and/or `activate`");
    const activation = toActivate && !fixedCatalog ? await activate(toActivate) : null;
    const active = new Set(pi.getActiveTools());
    const max = limit ?? 5;
    const hits = query ? search(index, query, max + 1) : [];
    // Raw GraphQL is the fallback: it ranks last unless the query asks for raw GraphQL.
    const wantsRaw = query !== undefined && tokenize(query).includes("raw");
    const ranked = wantsRaw ? hits : [...hits.filter(hit => hit.tool !== RAW_TOOL), ...hits.filter(hit => hit.tool === RAW_TOOL)];
    const candidates = ranked.slice(0, max).map(hit => ({
     tool: hit.tool,
     kind: hit.kind,
     score: Number(hit.score.toFixed(3)),
     summary: hit.summary,
     active: active.has(hit.tool),
     ...(fixedCatalog && (hit.kind === "Query" || hit.kind === "Mutation") ? { call: routes[hit.kind] } : {}),
    }));
    if (fixedCatalog) {
     const op = toActivate && operations.get(toActivate);
     if (toActivate && !op && !ALWAYS_ACTIVE.has(toActivate) && !direct.includes(toActivate)) throw new Error(`Unknown Linear tool "${toActivate}"`);
     const details = op
      ? { candidates, call: routes[op.kind], operation: op.tool, parameters: withoutIntent(op.parameters) }
      : { candidates, call: toActivate };
     return text(JSON.stringify(details), details);
    }
    const lines: string[] = [];
    if (toActivate) {
     lines.push(
      activation?.alwaysActive
       ? `${toActivate} is always active; call it directly.`
       : activation?.activated
        ? `Activated ${toActivate}${activation.evicted.length > 0 ? ` (removed the oldest: ${activation.evicted.join(", ")})` : ""}.`
        : `Activation of ${toActivate} is disabled in this session (activation seam off).`,
     );
    }
    if (query) lines.push(encodeOutput({ query, candidates }).text);
    if (!toActivate) lines.push("Nothing was activated. Call linear_tool_search again with `activate: <exact tool name>`.");
    return text(lines.join("\n"), { candidates, activation }, toActivate !== undefined && !activation?.alwaysActive && activation?.activated === null);
   },
  });

  pi.registerTool({
   name: "linear_schema_help",
   label: "Linear schema help",
   description:
    "Describe any name in the pinned Linear schema: an operation (tool name lq_issue or root field issue) with arguments, return fields and deprecation, or any object, input, interface, union, enum or scalar type. Unknown names get closest matches.",
   parameters: objectSchema({ name: { type: "string", minLength: 1 } }, ["name"]) as never,
   loadMode: "essential",
   defaultInactive: true,
   approval: "read",
   async execute(_id, params) {
    return text(describe((params as { name: string }).name));
   },
  });

  pi.registerTool({
   name: RAW_TOOL,
   label: "Linear GraphQL",
   description:
    "Fallback for Linear work that no linear_* or typed lq_*/lm_* tool covers; prefer those tools. Executes a raw GraphQL document against Linear with the selected connection. The document is validated against the pinned schema; names the pinned schema does not know are reported as validation=unknown and still sent. Queries need read approval, mutations need write approval. Subscriptions are rejected. With an actor=app connection every mutation that accepts createAsUser is attributed to the subagent author; the main session writes as the application and may not set createAsUser.",
   parameters: objectSchema(
    {
     document: { type: "string", minLength: 1 },
     variables: { type: "object", additionalProperties: true },
     operationName: { type: "string" },
    },
    ["document"],
   ) as never,
   loadMode: "essential",
   defaultInactive: true,
   approval: rawApproval,
   async execute(_id, params, signal, _onUpdate, ctx) {
    const { document, variables, operationName } = params as {
     document: string;
     variables?: Record<string, unknown>;
     operationName?: string;
    };
    const classified = classifyRawDocument(document, operationName);
    const call = openCall(ctx);
    let outbound = { document: classified.document, variables: variables ?? {} };
    if (classified.operation === "mutation" && attributes(call)) {
     const roots = classified.mutationRoots.flatMap(root => targets.get(root.field) ?? []);
     if (roots.length > 0) {
      outbound = injectCreateAsUser(outbound.document, outbound.variables, roots, call.author.label, operationName);
     }
    }
    // Response keys are taken from the document actually sent, fragments and aliases expanded.
    const mutationKeys = mutationPayloadRoots(outbound.document, operationName).map(root => root.alias);
    const result = await call.client.execute(outbound.document, outbound.variables, { signal, operationName });
    return renderResult(result, mutationKeys, classified.validation === "unknown" ? classified.unpinned : null);
   },
  });

  pi.registerTool({
   name: "linear_connections",
   label: "Linear connections",
   description: "List stored Linear connections (no secrets), the selected one and the session author.",
   parameters: objectSchema({}, []) as never,
   loadMode: "essential",
   defaultInactive: true,
   approval: "read",
   async execute(_id, _params, _signal, _onUpdate, ctx) {
    const payload = {
     selected: state.connectionId,
     effective: effectiveConnection(ctx.cwd),
     activeOperations: fixedCatalog ? fixed : state.activeOperations,
     author: state.actor,
     connections: store.list(),
    };
    return text(JSON.stringify(payload, null, 0), payload);
   },
  });

  for (const op of ergonomicOps) {
   pi.registerTool({
    name: op.name,
    label: op.name,
    description: op.description,
    parameters: op.parameters as never,
    loadMode: "essential",
    ...(op.onDemand ? { defaultInactive: true } : {}),
    approval: op.tier,
    async execute(_id, params, _signal, _onUpdate, ctx) {
     const call = openCall(ctx);
     const actorCtx = { actor: attributes(call) ? ("app" as const) : ("user" as const), authorLabel: call.author.label };
     const encoded = encodeOutput(await op.run(call.client, params as Record<string, unknown>, actorCtx));
     return text(encoded.text, {
      format: encoded.format,
      shape: encoded.shape,
      bytes: encoded.bytes,
     });
    },
   });
  }

  async function executeTyped(descriptor: OperationDescriptor, args: Record<string, unknown>, signal: AbortSignal | undefined, ctx: ExtensionContext) {
   const call = openCall(ctx);
   const target = descriptor.kind === "Mutation" ? targets.get(descriptor.root) : undefined;
   const attributed = target && attributes(call) ? attributeTypedArgs(args, target, call.author.label) : args;
   const { document, variables } = composeOperation(descriptor, attributed);
   const result = await call.client.execute(document, variables, { signal });
   return renderResult(result, descriptor.kind === "Mutation" ? [descriptor.root] : []);
  }

  for (const descriptor of catalog) {
   pi.registerTool({
    name: descriptor.tool,
    label: `${descriptor.kind}.${descriptor.root}`,
    description: `${descriptor.deprecated ? `[DEPRECATED: ${descriptor.deprecated}] ` : ""}${descriptor.description}`.slice(0, 1000),
    parameters: withoutIntent(descriptor.parameters) as never,
    loadMode: "essential",
    defaultInactive: true,
    approval: typedApproval(descriptor),
    execute: (_id, params, signal, _onUpdate, ctx) => executeTyped(descriptor, params as Record<string, unknown>, signal, ctx),
   });
  }

  for (const kind of ["Query", "Mutation"] as const) {
   const name = routes[kind];
   const tier = kind === "Query" ? "read" : "write";
   pi.registerTool({
    name,
    label: `Linear ${kind}`,
    description: `Run a typed ${kind} from linear_tool_search. Pass the exact ${kind === "Query" ? "lq_" : "lm_"} name as operation and its arguments as args.`,
    parameters: objectSchema({
     operation: { type: "string", minLength: 1 },
     args: { type: "object", additionalProperties: true },
    }, ["operation", "args"]) as never,
    loadMode: "essential",
    defaultInactive: true,
    approval(input) {
     const operation = (input as { operation?: string } | undefined)?.operation;
     if (!settings || !operation || operations.get(operation)?.kind !== kind) return { tier, policy: "deny" };
     const policies: Record<string, unknown> = cfgToolsApproval.get(settings);
     const configured = policies[operation];
     const policy = typeof configured === "string" ? configured.trim().toLowerCase() : undefined;
     if (policy === "deny" || policy === "prompt") return { tier, policy };
     const routePolicy = policies[name];
     if (typeof routePolicy === "string" && routePolicy.trim().toLowerCase() === "allow") return tier;
     const mode = cfgToolsApprovalMode.get(settings);
     if (tier === "write" && (mode === "always-ask" || mode === "always-ask-cached")) {
      return { tier, override: true, reason: `Approve ${operation} for this call only.` };
     }
     return tier;
    },
    async execute(id, params, signal, _onUpdate, ctx) {
     const { operation, args } = params as { operation: string; args: Record<string, unknown> };
     const op = operations.get(operation);
     if (!fixedCatalog || op?.kind !== kind) throw new Error(`Invalid operation for ${name}: ${operation}`);
     const checked = validateToolArguments(
      { name: operation, description: op.description, parameters: withoutIntent(op.parameters) as never },
      { type: "toolCall", id, name: operation, arguments: args },
     );
     return executeTyped(op, checked, signal, ctx);
    },
   });
  }

  pi.registerCommand("linear-login", {
   description: "Log in to Linear with OAuth (PKCE): /linear-login [user|app] [label]",
   handler: async (args: string, ctx: ExtensionCommandContext) => {
    const [first, ...rest] = args.trim().split(/\s+/).filter(Boolean);
    const actor: Actor = first === "app" ? "app" : "user";
    const label = (first === "app" || first === "user" ? rest : [first, ...rest]).filter(Boolean).join(" ") || `linear-${actor}`;
    let oauth: ResolvedOAuth;
    try {
     oauth = oauthFor(ctx.cwd);
    } catch (error) {
     ctx.ui.notify(`Linear settings are invalid: ${error instanceof Error ? error.message : String(error)}`, "error");
     return;
    }
    if ("missing" in oauth) {
     ctx.ui.notify(
      `Linear OAuth is not configured (missing: ${oauth.missing.join(", ")}). Register an OAuth application in Linear, then set linear.oauth.clientId and linear.oauth.redirectPort (the loopback port of the registered redirect URI http://127.0.0.1:<port>/callback) in the OMP settings; LINEAR_OAUTH_CLIENT_ID / LINEAR_OAUTH_CLIENT_SECRET override the client credentials. Or use /linear-key.`,
      "error",
     );
     return;
    }
    let summary: ConnectionSummary;
    try {
     summary = await loginOAuth({
      cfg: oauth.cfg,
      actor,
      label,
      store,
      fetchImpl,
      redirect: oauth.redirect,
      openUrl: options.openUrl ?? (async url => ctx.ui.notify(`Open to authorize Linear: ${url}`, "info")),
     });
    } catch (error) {
     ctx.ui.notify(`Linear login failed: ${error instanceof Error ? error.message : String(error)}`, "error");
     return;
    }
    select(summary.id);
    ctx.ui.notify(`Linear connection ${summary.id} (${summary.label}, ${summary.actor}) stored and selected.`, "info");
   },
  });

  pi.registerCommand("linear-key", {
   description: "Store a Linear personal API key: /linear-key [label] (the key is requested in a dialog, never typed inline)",
   handler: async (args: string, ctx: ExtensionCommandContext) => {
    const label = args.trim() || "linear-api-key";
    const apiKey = (await ctx.ui.input("Linear API key", "lin_api_..."))?.trim();
    if (!apiKey) {
     ctx.ui.notify("No API key entered; nothing stored.", "warning");
     return;
    }
    const id = `key-${randomUUID().slice(0, 8)}`;
    await store.transaction(tx =>
     tx.upsert({
      id,
      kind: "api_key",
      label,
      actor: "user",
      workspace: null,
      createdAt: new Date().toISOString(),
      secret: { apiKey },
     }),
    );
    select(id);
    ctx.ui.notify(`Linear API key stored as ${id} and selected.`, "info");
   },
  });

  pi.registerCommand("linear-use", {
   description: "Select a stored Linear connection for this session: /linear-use <id>",
   getArgumentCompletions: prefix =>
    store
     .list()
     .filter(c => c.id.startsWith(prefix))
     .map(c => ({ value: c.id, label: `${c.id} — ${c.label} (${c.kind}, ${c.actor})` })),
   handler: async (args: string, ctx: ExtensionCommandContext) => {
    const id = args.trim();
    if (!id || !store.get(id)) {
     ctx.ui.notify(
      `Unknown Linear connection "${id}". Known: ${store.list().map(c => c.id).join(", ") || "none"}.`,
      "error",
     );
     return;
    }
    select(id);
    ctx.ui.notify(`Linear connection ${id} selected.`, "info");
   },
  });

  pi.registerCommand("linear-logout", {
   description: "Remove a stored Linear connection (revokes OAuth tokens when possible): /linear-logout [id]",
   handler: async (args: string, ctx: ExtensionCommandContext) => {
    const id = args.trim() || state.connectionId;
    const connection = id ? store.get(id) : undefined;
    if (!id || !connection) {
     ctx.ui.notify(`Unknown Linear connection "${id ?? ""}"; nothing removed.`, "error");
     return;
    }
    if (connection.kind === "oauth") {
     const oauth = oauthFor(ctx.cwd);
     if ("missing" in oauth) {
      ctx.ui.notify("OAuth client not configured; token removed locally without revocation.", "warning");
     } else {
      try {
       await revokeToken(oauth.cfg, connection.secret.accessToken, fetchImpl);
      } catch (error) {
       const message = safeMessage(error instanceof Error ? error.message : String(error), connectionSecrets(connection, ctx.cwd));
       ctx.ui.notify(`Token revocation failed (${message}); removing locally.`, "warning");
      }
     }
    }
    const removed = await store.transaction(tx => tx.remove(id));
    if (state.connectionId === id) select(null);
    ctx.ui.notify(removed ? `Linear connection ${id} removed.` : `Linear connection ${id} was already removed.`, "info");
   },
  });
 };
}

export default createLinearExtension();
