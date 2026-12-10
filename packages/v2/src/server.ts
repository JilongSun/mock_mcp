import { timingSafeEqual } from "node:crypto";
import { env } from "node:process";
import { MCPServer, acceptedContent, inputRequired, inputResponse, text } from "mcp-use";
import { z } from "zod";
import {
  getMockServerStatus,
  mockDocuments,
  mockKnowledgeBase,
  mockLocations,
  mockOrders,
  mockProducts,
  mockUsers,
  paginate,
} from "@mock-mcp/shared";
import { mockDelay } from "@mock-mcp/shared";
import type { MockLocation, MockOrder } from "@mock-mcp/shared";

function object<T extends object>(data: T) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
}

function error(message: string) {
  return { isError: true as const, content: [{ type: "text" as const, text: message }] };
}

function widget<T extends object>(config: { props: T; output: ReturnType<typeof text> }) {
  return { content: config.output.content, structuredContent: config.props };
}

function jsonResource(uri: URL, data: object) {
  return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(data) }] };
}

function markdownResource(uri: URL, content: string) {
  return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: content }] };
}

// ─── Server ──────────────────────────────────────────────────────────
// Read through node:process so the value survives bundling: the build inlines
// `process.env`, but keeps Node builtins external.
const legacy: "stateless" | "reject" = env.MCP_LEGACY === "reject" ? "reject" : "stateless";

/**
 * Bearer token required on `/mcp` when the `auth` capability is enabled.
 * Absent means the endpoint is open, which is the default for this mock.
 */
const authToken = env.MCP_AUTH_TOKEN?.trim() || null;

/** Syslog severities, ordered from most to least verbose (RFC 5424). */
const LOG_SEVERITIES = [
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
] as const;

type LogSeverity = (typeof LOG_SEVERITIES)[number];

/** Hono request variables shared between the HTTP middleware and tool callbacks. */
type RequestVariables = {
  Variables: {
    /**
     * Log level the caller asked for through
     * `_meta["io.modelcontextprotocol/logLevel"]`, or `null` when it asked for
     * none — which means the server must stay silent.
     */
    requestedLogLevel: LogSeverity | null;
  };
};

export const server = new MCPServer<never, RequestVariables>({
  name: "enterprise-ops-hub",
  title: "Enterprise Operations Hub",
  version: "1.0.0",
  description:
    "Enterprise operations platform providing team directory, product catalog, order management, knowledge base, location intelligence, analytics, and DevOps monitoring — all accessible through MCP tools, resources, prompts, and interactive visual widgets.",
  instructions:
    "You have access to the Enterprise Operations Hub. Use the tools to search users, browse products, manage orders, explore locations, generate reports, search the knowledge base, and monitor system health. Use the visual widgets for rich data presentation. For sensitive actions, use the approval workflow tools.",
  legacy,
});

export default server;

// ─── Bearer authentication ───────────────────────────────────────────
// Registered on the MCP endpoint only, so the inspector and view assets stay
// reachable while `/mcp` requires a token. This is deliberately not an OAuth
// resource server: there is no protected-resource metadata or authorization
// server discovery, so a client has to be handed the token out of band.
if (authToken !== null) {
  const expected = Buffer.from(`Bearer ${authToken}`);

  server.use("/mcp", async (context, next) => {
    const presented = Buffer.from(context.req.header("authorization") ?? "");
    const ok = presented.length === expected.length && timingSafeEqual(presented, expected);
    if (!ok) {
      return context.body(null, 401, {
        "WWW-Authenticate": 'Bearer realm="mock-mcp", error="invalid_token"',
      });
    }
    await next();
  });
}

// ─── Log level (per-request, with a legacy fallback) ─────────────────
// 2026-07-28 replaced `logging/setLevel` with `_meta["io.modelcontextprotocol/logLevel"]`
// and requires the server to stay silent when that field is absent. The SDK
// lifts the key off `_meta` before callbacks run, so the raw body is the only
// place left to read it: parse a clone in HTTP middleware (the request itself
// must stay untouched for the SDK) and hand the value to callbacks through the
// Hono context.
const LOG_LEVEL_META_KEY = "io.modelcontextprotocol/logLevel";

function isLogSeverity(value: unknown): value is LogSeverity {
  return typeof value === "string" && (LOG_SEVERITIES as readonly string[]).includes(value);
}

/**
 * Level a 2025-era client asked for through `logging/setLevel`.
 *
 * The stateless legacy shim rebuilds the server per request, so neither the SDK
 * nor a session can hold this. The mock remembers the most recent request for
 * the process — enough to exercise the opt-in path, and still silent until a
 * client actually asks.
 */
let legacyLogLevel: LogSeverity | null = null;

interface LogPolicy {
  /** Level to apply to this request's tool callbacks, or `null` for silence. */
  level: LogSeverity | null;
}

/** Resolve the log policy from a single or batched JSON-RPC payload. */
async function readLogPolicy(request: Request): Promise<LogPolicy> {
  if (request.method !== "POST") return { level: null };

  let payload: unknown;
  try {
    payload = await request.clone().json();
  } catch {
    return { level: null };
  }

  let modern = false;
  let fromMeta: LogSeverity | null = null;
  let setLevel: LogSeverity | null = null;

  for (const message of Array.isArray(payload) ? payload : [payload]) {
    const { method, params } = (message ?? {}) as {
      method?: unknown;
      params?: { _meta?: Record<string, unknown>; level?: unknown };
    };
    const meta = params?._meta ?? {};

    if (method === "logging/setLevel" && isLogSeverity(params?.level)) {
      setLevel = params.level;
      continue;
    }
    if (typeof meta["io.modelcontextprotocol/protocolVersion"] === "string") modern = true;
    const level = meta[LOG_LEVEL_META_KEY];
    if (isLogSeverity(level)) fromMeta = level;
  }

  if (setLevel !== null) legacyLogLevel = setLevel;

  // Modern requests opt in per request; legacy ones inherit the last setLevel.
  return { level: modern ? fromMeta : fromMeta ?? legacyLogLevel };
}

server.use("/mcp", async (context, next) => {
  const policy = await readLogPolicy(context.req.raw);
  context.set("requestedLogLevel", policy.level);
  await next();
});

/** Whether a message at `level` clears the level the caller asked for. */
function logLevelAllows(level: LogSeverity, requested: LogSeverity | null): boolean {
  if (requested === null) return false;
  return LOG_SEVERITIES.indexOf(level) >= LOG_SEVERITIES.indexOf(requested);
}

// ─── Reusable Schemas ───────────────────────────────────────────────
const userRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["admin", "editor", "viewer", "developer"]),
  avatar: z.string(),
  department: z.string(),
  joinedAt: z.string(),
});

const productRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string(),
  price: z.number(),
  currency: z.string(),
  stock: z.number(),
  rating: z.number(),
  description: z.string(),
});

const orderItemSchema = z.object({
  productId: z.string(),
  name: z.string(),
  quantity: z.number(),
  price: z.number(),
});

const orderStatusSchema = z.enum(["pending", "processing", "shipped", "delivered", "cancelled"]);

type OrderStatus = z.infer<typeof orderStatusSchema>;

const orderRowSchema = z.object({
  id: z.string(),
  customer: z.string(),
  items: z.array(orderItemSchema),
  total: z.number(),
  status: orderStatusSchema,
  placedAt: z.string(),
  shippedAt: z.string().nullable(),
});

const locationRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  lat: z.number(),
  lng: z.number(),
  type: z.enum(["restaurant", "park", "museum", "cafe", "hotel", "shopping", "landmark"]),
  rating: z.number(),
  address: z.string(),
});

// ═══════════════════════════════════════════════════════════════════════
// TOOLS
// ═══════════════════════════════════════════════════════════════════════

// ─── 1. search-users (with widget) ───────────────────────────────────
export const searchUsers = server.tool(
  {
    name: "search-users",
    description:
      "Search users across the organization by name, role, or department. Returns results in a visual widget with user cards showing avatars, roles, and departments.",
    schema: z.object({
      query: z.string().optional().describe("Search query to match against user name or email"),
      role: z.enum(["admin", "editor", "viewer", "developer"]).optional().describe("Filter users by role"),
      limit: z.number().min(1).max(50).optional().default(20).describe("Maximum number of results to return"),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: z.object({ query: z.string(), role: z.string().nullable(), results: z.array(userRowSchema), total: z.number() }),
    view: { name: "user-search-results" },
  },
  async ({ query, role, limit }) => {
    await mockDelay(400, 1200);
    let results = mockUsers;
    if (query) {
      const q = query.toLowerCase();
      results = results.filter((u) => u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q) || u.department.toLowerCase().includes(q));
    }
    if (role) results = results.filter((u) => u.role === role);
    results = results.slice(0, limit);
    return widget({
      props: { query: query ?? "", role: role ?? null, results, total: results.length },
      output: text(`Found ${results.length} user(s)${query ? ` matching "${query}"` : ""}${role ? ` with role "${role}"` : ""}`),
    });
  }
);

// ─── 2. get-product-details (no widget) ─────────────────────────────
export const getProductDetails = server.tool(
  {
    name: "get-product-details",
    description: "Get detailed product information including pricing, stock levels, ratings, and full description by product ID",
    schema: z.object({ productId: z.string().describe("The product ID (e.g., 'p-001')") }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: productRowSchema,
  },
  async ({ productId }) => {
    await mockDelay(200, 600);
    const product = mockProducts.find((p) => p.id === productId);
    if (!product) return error(`Product "${productId}" not found. Available: ${mockProducts.map((p) => p.id).join(", ")}`);
    return object(product);
  }
);

// ─── 3. list-orders (with widget) ────────────────────────────────────
export const listOrders = server.tool(
  {
    name: "list-orders",
    description: "List orders with pagination and optional status filter. Displays in a visual widget with color-coded status badges and expandable line items.",
    schema: z.object({
      status: z.enum(["pending", "processing", "shipped", "delivered", "cancelled"]).optional().describe("Filter orders by status"),
      page: z.number().min(1).optional().default(1).describe("Page number (1-based)"),
      pageSize: z.number().min(5).max(50).optional().default(10).describe("Number of orders per page"),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: z.object({ orders: z.array(orderRowSchema), page: z.number(), pageSize: z.number(), total: z.number(), totalPages: z.number() }),
    view: { name: "order-list" },
  },
  async ({ status, page, pageSize }) => {
    await mockDelay(500, 1500);
    const filtered = status ? mockOrders.filter((o) => o.status === status) : mockOrders;
    const paginated = paginate(filtered, page, pageSize);
    return widget({
      props: { orders: paginated.data as MockOrder[], page: paginated.page, pageSize: paginated.pageSize, total: paginated.total, totalPages: paginated.totalPages },
      output: text(`Showing page ${paginated.page} of ${paginated.totalPages} (${paginated.total} total orders)`),
    });
  }
);

// ─── 4. create-document (no widget) ──────────────────────────────────
export const createDocument = server.tool(
  {
    name: "create-document",
    description: "Create a new document (report, memo, guide, or spec) with tags for categorization. Returns the created document metadata.",
    schema: z.object({
      title: z.string().min(1).describe("Document title"),
      content: z.string().min(1).describe("Document body content"),
      type: z.enum(["report", "memo", "guide", "spec"]).describe("Document type"),
      tags: z.array(z.string()).optional().default([]).describe("List of tags for categorization"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    outputSchema: z.object({ id: z.string(), title: z.string(), type: z.string(), createdAt: z.string(), tags: z.array(z.string()) }),
  },
  async ({ title, content, type, tags }) => {
    await mockDelay(300, 1000);
    const docId = `doc-${String(mockDocuments.length + 1).padStart(3, "0")}`;
    return object({
      id: docId, title, type, createdAt: new Date().toISOString(), tags,
      status: "created", contentLength: content.length,
    });
  }
);

// ─── 5. get-location-info (with map widget) ──────────────────────────
// Every mock POI sits in NYC, so the defaults below drop a first-time caller straight into a
// populated result set instead of an empty map.
const DEFAULT_CENTER = { lat: 40.7359, lng: -73.9911, label: "Union Square, Manhattan" };

/** Great-circle distance in kilometers. */
function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export const getLocationInfo = server.tool(
  {
    name: "get-location-info",
    description: `Discover nearby points of interest (POIs) around a latitude/longitude coordinate. Returns the closest matches within \`radius\` km, drawn on an interactive map widget with color-coded pins by POI type — restaurants, parks, museums, cafés, hotels, shopping, and landmarks. All mock POIs are in New York City; the defaults (${DEFAULT_CENTER.label}) return a full map, so the tool is safe to call with no arguments.`,
    schema: z.object({
      lat: z.number().min(-90).max(90).optional().default(DEFAULT_CENTER.lat).describe(`Latitude of the search center. Default ${DEFAULT_CENTER.lat} (${DEFAULT_CENTER.label}). Mock POIs are all in NYC, so coordinates far outside it return an empty map.`),
      lng: z.number().min(-180).max(180).optional().default(DEFAULT_CENTER.lng).describe(`Longitude of the search center. Default ${DEFAULT_CENTER.lng} (${DEFAULT_CENTER.label}).`),
      radius: z.number().min(0.01).max(50).optional().default(5).describe("Search radius in kilometers (0.01–50). Every mock POI lies within ~6 km of the default center, so values above that all return the same set. Try 0.5 for a walkable cluster, 3 for a neighborhood."),
      types: z.array(z.enum(["restaurant", "park", "museum", "cafe", "hotel", "shopping", "landmark"])).optional().describe('Restrict to specific POI types, e.g. ["restaurant","cafe"]. Omit to include all 7 types.'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: z.object({ centerLat: z.number(), centerLng: z.number(), radius: z.number(), locations: z.array(locationRowSchema), total: z.number(), inRadius: z.number() }),
    view: { name: "location-map" },
  },
  async ({ lat, lng, radius, types }) => {
    await mockDelay(600, 2000);

    const inRange = mockLocations
      .filter((loc) => !types || types.length === 0 || types.includes(loc.type))
      .map((loc) => ({ loc, distanceKm: haversineKm(lat, lng, loc.lat, loc.lng) }))
      .filter(({ distanceKm }) => distanceKm <= radius)
      .sort((a, b) => a.distanceKm - b.distanceKm);

    const selected = inRange.slice(0, 8).map(({ loc }) => loc);
    const capped = inRange.length > selected.length;
    const typeNote = types && types.length > 0 ? ` of type ${types.join("/")}` : "";
    const emptyNote =
      inRange.length === 0
        ? " Nothing found — widen the radius, drop the type filter, or use coordinates near NYC (e.g. 40.7359, -73.9911)."
        : "";

    return widget({
      props: {
        centerLat: lat,
        centerLng: lng,
        radius,
        locations: selected as MockLocation[],
        total: selected.length,
        inRadius: inRange.length,
      },
      output: text(
        `Found ${selected.length}${capped ? ` of ${inRange.length}` : ""} location(s)${typeNote} near (${lat.toFixed(4)}, ${lng.toFixed(4)}) within ${radius}km${
          capped ? ", nearest first" : ""
        }.${emptyNote}`
      ),
    });
  }
);

// ─── 6. generate-report (no widget) ──────────────────────────────────
export const generateReport = server.tool(
  {
    name: "generate-report",
    description: "Generate an analytics report with key metrics across sales, usage, performance, or security domains. Supports multiple date ranges.",
    schema: z.object({
      reportType: z.enum(["sales", "usage", "performance", "security"]).describe("Type of report to generate"),
      dateRange: z.enum(["7d", "30d", "90d", "1y"]).optional().default("30d").describe("Date range for the report data"),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: z.object({ reportType: z.string(), dateRange: z.string(), generatedAt: z.string(), metrics: z.record(z.string(), z.number()), summary: z.string() }),
  },
  async ({ reportType, dateRange }) => {
    await mockDelay(800, 2500);
    const metrics: Record<string, Record<string, number>> = {
      sales: { totalRevenue: 125000 + Math.floor(Math.random() * 50000), avgOrderValue: 245 + Math.floor(Math.random() * 100), conversionRate: Math.round((0.032 + Math.random() * 0.02) * 10000) / 10000, newCustomers: 340 + Math.floor(Math.random() * 200), churnRate: Math.round((0.05 + Math.random() * 0.03) * 10000) / 10000 },
      usage: { dailyActiveUsers: 12500 + Math.floor(Math.random() * 5000), avgSessionMinutes: 12 + Math.floor(Math.random() * 20), apiCalls: 850000 + Math.floor(Math.random() * 200000), errorRate: Math.round((0.001 + Math.random() * 0.005) * 10000) / 10000, p99LatencyMs: 120 + Math.floor(Math.random() * 200) },
      performance: { uptimePercent: Math.round((99.9 + Math.random() * 0.099) * 100) / 100, avgResponseTimeMs: 45 + Math.floor(Math.random() * 80), throughputRps: 320 + Math.floor(Math.random() * 200), errorCount: Math.floor(Math.random() * 50), cpuAvgPercent: 35 + Math.floor(Math.random() * 40) },
      security: { blockedAttempts: 1200 + Math.floor(Math.random() * 3000), vulnerabilitiesFound: Math.floor(Math.random() * 15), patchesApplied: 8 + Math.floor(Math.random() * 12), mfaEnrollmentRate: Math.round((0.72 + Math.random() * 0.25) * 100) / 100, auditScore: 85 + Math.floor(Math.random() * 15) },
    };
    const summaries: Record<string, string> = {
      sales: `Sales report covering the last ${dateRange}. Key metrics include total revenue, average order value, conversion rate, new customer acquisition, and churn rate.`,
      usage: `Usage report covering the last ${dateRange}. Key metrics include DAU, average session duration, API call volume, error rate, and P99 latency.`,
      performance: `Performance report covering the last ${dateRange}. Key metrics include uptime, average response time, throughput, error count, and CPU utilization.`,
      security: `Security report covering the last ${dateRange}. Key metrics include blocked attempts, vulnerabilities found, patches applied, MFA enrollment, and audit score.`,
    };
    return object({ reportType, dateRange, generatedAt: new Date().toISOString(), metrics: metrics[reportType], summary: summaries[reportType] });
  }
);

// ─── 7. search-knowledge (no widget) ─────────────────────────────────
export const searchKnowledge = server.tool(
  {
    name: "search-knowledge",
    description: "Search the knowledge base for help articles and documentation. Supports filtering by category (account, API, general).",
    schema: z.object({
      query: z.string().describe("Search query for knowledge base articles"),
      category: z.enum(["account", "api", "general"]).optional().describe("Filter by knowledge base category"),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: z.object({ query: z.string(), results: z.array(z.object({ id: z.string(), title: z.string(), content: z.string(), category: z.string() })), total: z.number() }),
  },
  async ({ query, category }) => {
    await mockDelay(300, 900);
    const q = query.toLowerCase();
    let results = mockKnowledgeBase.filter((k) => k.title.toLowerCase().includes(q) || k.content.toLowerCase().includes(q));
    if (category) results = results.filter((k) => k.category === category);
    return object({ query, results, total: results.length });
  }
);

// ─── 8. get-server-status (no widget) ────────────────────────────────
export const getServerStatus = server.tool(
  {
    name: "get-server-status",
    description: "Get current server health status including uptime, request volume, active connections, memory usage, and CPU load.",
    schema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: z.object({ uptime: z.number(), version: z.string(), requestCount: z.number(), activeConnections: z.number(), memoryUsageMB: z.number(), cpuPercent: z.number(), lastRestart: z.string() }),
  },
  async () => {
    await mockDelay(100, 400);
    return object(getMockServerStatus());
  }
);

// ─── 9. list-roots (Roots capability) ─────────────────────────────────
export const listRoots = server.tool(
  {
    name: "list-roots",
    description: "List filesystem roots shared by the client. Tests the roots capability of the MCP bridge — if the bridge correctly forwards this capability from the host, you will see the host's shared directories.",
    schema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: z.object({ supported: z.boolean(), roots: z.array(z.object({ uri: z.string(), name: z.string().optional() })), note: z.string() }),
  },
  async (_params, ctx) => {
    await mockDelay(100, 300);
    if (!ctx.client.can("roots")) {
      return object({ supported: false, roots: [], note: "Client does not support roots capability. The bridge may not be forwarding this." });
    }
    const response = inputResponse(ctx.inputResponses, "roots");
    if (response.kind === "missing") {
      return inputRequired({ inputRequests: { roots: inputRequired.listRoots() } });
    }
    if (response.kind !== "roots") return error("Unexpected roots response.");
    return object({ supported: true, roots: response.roots, note: `Found ${response.roots.length} root(s) from client.` });
  }
);

// ─── 10. request-approval (Elicitation — simple form) ─────────────────
export const requestApproval = server.tool(
  {
    name: "request-approval",
    description: "Request user approval via an elicitation form. Asks the user to approve or reject an action. Tests the elicitation capability of the MCP bridge.",
    schema: z.object({
      action: z.string().describe("The action requiring approval (e.g., 'delete-user', 'deploy-release')"),
      details: z.string().optional().describe("Additional context for the approval request"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    outputSchema: z.object({ approved: z.boolean(), reason: z.string(), note: z.string() }),
  },
  async (params, ctx) => {
    await mockDelay(200, 500);
    if (!ctx.client.can("elicitation")) {
      return object({ approved: false, reason: "", note: "Client does not support elicitation capability. The bridge may not be forwarding this." });
    }
    const schema = z.object({
      approved: z.boolean().describe("Approve this action?"),
      reason: z.string().optional().describe("Reason for your decision"),
    });
    const response = inputResponse(ctx.inputResponses, "approval");
    if (response.kind === "elicit" && response.action !== "accept") {
      return object({ approved: false, reason: "", note: `Approval ${response.action}.` });
    }
    const result = acceptedContent(ctx.inputResponses, "approval", schema);
    if (!result) {
      return inputRequired({ inputRequests: { approval: inputRequired.elicit({
        message: `Approval needed: **${params.action}**${params.details ? `\n\n${params.details}` : ""}\n\nDo you approve this action?`,
        requestedSchema: schema,
      }) } });
    }
    return object({ approved: result.approved, reason: result.reason ?? "", note: "Approval collected via elicitation." });
  }
);

// ─── 11. collect-feedback (Elicitation — rating form) ─────────────────
export const collectFeedback = server.tool(
  {
    name: "collect-feedback",
    description: "Collect structured user feedback via an elicitation form with rating and comments. Tests complex elicitation schemas.",
    schema: z.object({
      topic: z.string().describe("What the feedback is about (e.g., 'search feature', 'order UI')"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    outputSchema: z.object({ supported: z.boolean(), rating: z.number(), comment: z.string(), note: z.string() }),
  },
  async (params, ctx) => {
    await mockDelay(300, 600);
    if (!ctx.client.can("elicitation")) {
      return object({ supported: false, rating: 0, comment: "", note: "Client does not support elicitation capability." });
    }
    const schema = z.object({
      rating: z.number().min(1).max(5).describe("Rating (1 = poor, 5 = excellent)"),
      comment: z.string().optional().describe("Any additional comments?"),
    });
    const response = inputResponse(ctx.inputResponses, "feedback");
    if (response.kind === "elicit" && response.action !== "accept") {
      return error(`Feedback ${response.action}.`);
    }
    const result = acceptedContent(ctx.inputResponses, "feedback", schema);
    if (!result) {
      return inputRequired({ inputRequests: { feedback: inputRequired.elicit({
        message: `Please rate your experience with: **${params.topic}**`,
        requestedSchema: schema,
      }) } });
    }
    return object({ supported: true, rating: result.rating, comment: result.comment ?? "", note: "Feedback collected via elicitation." });
  }
);

// ─── 12. summarize-text (Sampling capability) ─────────────────────────
export const summarizeText = server.tool(
  {
    name: "summarize-text",
    description: "Send text to the client's LLM for summarization via the sampling capability. The server delegates LLM work back to the client.",
    schema: z.object({
      text: z.string().min(10).describe("Text to summarize (min 10 chars)"),
      maxLength: z.number().min(10).max(500).optional().default(80).describe("Target summary length in words"),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: z.object({ supported: z.boolean(), summary: z.string(), model: z.string(), note: z.string() }),
  },
  async (params, ctx) => {
    await mockDelay(400, 1000);
    if (!ctx.client.can("sampling")) {
      return object({ supported: false, summary: "", model: "", note: "Client does not support sampling capability. The bridge may not be forwarding this." });
    }
    const response = inputResponse(ctx.inputResponses, "summary");
    if (response.kind === "missing") {
      return inputRequired({ inputRequests: { summary: inputRequired.createMessage({
        messages: [{ role: "user", content: { type: "text", text: `Summarize the following text in no more than ${params.maxLength} words:\n\n${params.text}` } }],
        maxTokens: params.maxLength * 3,
      }) } });
    }
    if (response.kind !== "sampling") return error("Unexpected sampling response.");
    const blocks = Array.isArray(response.result.content) ? response.result.content : [response.result.content];
    const summary = blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    return object({ supported: true, summary, model: response.result.model, note: "Summary generated via client sampling." });
  }
);

// ─── 13. list-client-capabilities (Capabilities introspection) ────────
export const listClientCapabilities = server.tool(
  {
    name: "list-client-capabilities",
    description: "Returns the full set of client capabilities advertised during initialization. Useful for debugging what the MCP bridge forwards from the host.",
    schema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: z.object({ capabilities: z.record(z.string(), z.unknown()), clientInfo: z.object({ name: z.string(), version: z.string() }), supportsApps: z.boolean(), user: z.unknown() }),
  },
  async (_params, ctx) => {
    await mockDelay(50, 150);
    const clientInfo = ctx.client.info();
    return object({
      capabilities: ctx.client.capabilities(),
      clientInfo: { name: clientInfo.name ?? "unknown", version: clientInfo.version ?? "unknown" },
      supportsApps: ctx.client.supportsViews(),
      user: ctx.client.user() ?? null,
    });
  }
);

// ─── 14. get-user-context (User context) ──────────────────────────────
export const getUserContext = server.tool(
  {
    name: "get-user-context",
    description: "Returns the current user's context information (locale, location, timezone) as provided by the client.",
    schema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: z.object({ user: z.object({ subject: z.string(), locale: z.string(), timezone: z.string(), location: z.string() }).nullable(), sessionId: z.string(), note: z.string() }),
  },
  async (_params, ctx) => {
    await mockDelay(50, 150);
    const user = ctx.client.user();
    const loc = user?.location;
    return object({
      user: user ? {
        subject: user.subject ?? "unknown",
        locale: user.locale ?? "unknown",
        timezone: user.location?.timezone ?? `UTC${"?"}`,
        location: loc ? [loc.city, loc.region, loc.country].filter(Boolean).join(", ") || "unknown" : "unknown",
      } : null,
      sessionId: "stateless",
      note: "Stateless transport has no session ID. If user is null, the bridge may not be forwarding user identity.",
    });
  }
);

// ─── 15. audit-warehouse-inventory (long-running scan) ────────────────
// Real warehouse audits are slow: each SKU's counted quantity has to come back
// from that site's warehouse system before it can be compared with the
// catalogue. The scan runs in batches, which is what the progress notifications
// report. Notifications are opt-in — see `req.requestedLogLevel` below and the
// progress token gate inside `ctx.reportProgress`.
const WAREHOUSES = ["manhattan-dc", "brooklyn-dc", "queens-dc"] as const;

/** Stable pseudo-random bucket, so a given SKU always reconciles the same way. */
function inventoryNoise(seed: string): number {
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

const inventoryDiscrepancySchema = z.object({
  productId: z.string(),
  name: z.string(),
  systemStock: z.number(),
  countedStock: z.number(),
  delta: z.number(),
});

export const auditWarehouseInventory = server.tool(
  {
    name: "audit-warehouse-inventory",
    description:
      "Scan a warehouse's counted stock against catalogue inventory and return every discrepancy. The scan is genuinely slow — each batch waits on that site's warehouse system — so it reports per-batch progress and emits one structured log line per batch, but only when the client asks for them.",
    schema: z.object({
      warehouse: z
        .enum(WAREHOUSES)
        .optional()
        .default("manhattan-dc")
        .describe("Warehouse site to audit"),
      category: z
        .enum(["Electronics", "Furniture", "Accessories"])
        .optional()
        .describe("Restrict the audit to a single product category"),
      batchSize: z
        .number()
        .min(1)
        .max(12)
        .optional()
        .default(4)
        .describe("SKUs scanned per batch; the resulting batch count drives progress reporting"),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: z.object({
      warehouse: z.enum(WAREHOUSES),
      category: z.string().nullable(),
      skusAudited: z.number(),
      batches: z.number(),
      matched: z.number(),
      discrepancies: z.array(inventoryDiscrepancySchema),
      elapsedMs: z.number(),
      note: z.string(),
    }),
  },
  async (params, ctx) => {
    const startedAt = Date.now();
    const scope = params.category
      ? mockProducts.filter((product) => product.category === params.category)
      : mockProducts;
    const batchSize = params.batchSize;
    const batches = Math.max(1, Math.ceil(scope.length / batchSize));
    const requestedLogLevel = ctx.get("requestedLogLevel");

    const discrepancies: z.infer<typeof inventoryDiscrepancySchema>[] = [];
    let progressReported = false;
    let logsSent = 0;

    for (let batch = 1; batch <= batches; batch += 1) {
      const slice = scope.slice((batch - 1) * batchSize, batch * batchSize);
      const batchStartedAt = Date.now();
      await mockDelay(200, 500);

      for (const product of slice) {
        const noise = inventoryNoise(`${params.warehouse}:${product.id}`);
        if (noise % 5 !== 0) continue;
        const drift = ((noise >>> 3) % 7) - 3 || 1;
        discrepancies.push({
          productId: product.id,
          name: product.name,
          systemStock: product.stock,
          countedStock: Math.max(0, product.stock + drift),
          delta: drift,
        });
      }

      progressReported =
        (await ctx.reportProgress(
          batch,
          batches,
          `Scanned batch ${batch}/${batches} (${slice.length} SKU${slice.length === 1 ? "" : "s"})`,
        )) || progressReported;

      if (logLevelAllows("info", requestedLogLevel)) {
        await ctx.sendLog(
          "info",
          `audit ${params.warehouse}: batch ${batch}/${batches} reconciled in ${Date.now() - batchStartedAt}ms`,
          "inventory-audit",
        );
        logsSent += 1;
      }
    }

    const matched = scope.length - discrepancies.length;
    const requested = [
      progressReported ? "progress streamed" : "progress not requested",
      logsSent > 0 ? `${logsSent} log line(s) sent` : "logging not requested",
    ].join(", ");

    return object({
      warehouse: params.warehouse,
      category: params.category ?? null,
      skusAudited: scope.length,
      batches,
      matched,
      discrepancies,
      elapsedMs: Date.now() - startedAt,
      note: `Audited ${scope.length} SKU(s) at ${params.warehouse} across ${batches} batch(es): ${matched} matched, ${discrepancies.length} discrepancy(ies). ${requested}.`,
    });
  }
);


// ─── In-memory order mutation log (mock — cleared on restart) ────────
// Interactive widgets mutate `mockOrders` in place, so every accepted change is also pushed here
// to keep the scenario reversible. The stack only lives as long as the process.
interface OrderStatusChange {
  orderId: string;
  from: OrderStatus;
  to: OrderStatus;
  fromShippedAt: string | null;
}

const orderStatusHistory: OrderStatusChange[] = [];

const historyEntrySchema = z.object({
  orderId: z.string(),
  from: orderStatusSchema,
  to: orderStatusSchema,
});

/** Most recent changes first, capped at the display limit — what the widget's Undo button unwinds. */
function recentOrderHistory(): { orderId: string; from: OrderStatus; to: OrderStatus }[] {
  return orderStatusHistory
    .slice(-5)
    .reverse()
    .map((c) => ({ orderId: c.orderId, from: c.from, to: c.to }));
}

const orderHistorySchema = z.array(historyEntrySchema);

type HistoryEntry = { orderId: string; from: OrderStatus; to: OrderStatus };

/**
 * Rows to hand back. Mutations echo the ids the widget is already showing so a row cannot vanish
 * mid-interaction (e.g. updating the last "pending" order out of a pending-filtered view).
 */
function windowOrders(visibleIds?: string[], filterStatus?: OrderStatus, limit = 5): MockOrder[] {
  if (visibleIds && visibleIds.length > 0) {
    return visibleIds
      .map((id) => mockOrders.find((o) => o.id === id))
      .filter((o): o is MockOrder => o !== undefined)
      .map((o) => ({ ...o }));
  }
  const filtered = filterStatus ? mockOrders.filter((o) => o.status === filterStatus) : mockOrders;
  return filtered.slice(0, limit).map((o) => ({ ...o }));
}

/** The single response shape both order tools return, so the widget can just replace its state. */
function snapshotProps(orders: MockOrder[], undone: HistoryEntry[], note: string) {
  return {
    orders,
    total: orders.length,
    history: recentOrderHistory(),
    historyDepth: orderStatusHistory.length,
    undone,
    note,
  };
}

/** Every order-manager response carries the same snapshot so the widget can replace its state wholesale. */
const orderSnapshotSchema = z.object({
  orders: z.array(orderRowSchema),
  total: z.number(),
  history: orderHistorySchema,
  historyDepth: z.number(),
  undone: z.array(historyEntrySchema),
  note: z.string(),
});

type OrderSnapshot = z.infer<typeof orderSnapshotSchema>;

// ─── 16. manage-orders (widget launcher) ─────────────────────────────
export const manageOrders = server.tool(
  {
    name: "manage-orders",
    description:
      "Open an interactive order manager widget with status badges and one-click status filters. The widget performs its own mutations through apply-order-action, which is not intended to be called by a model.",
    schema: z.object({
      filterStatus: orderStatusSchema.optional().describe("Only show orders currently in this status"),
      limit: z.number().min(1).max(20).optional().default(5).describe("Maximum number of orders to show"),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: orderSnapshotSchema,
    view: { name: "order-actions" },
  },
  async ({ filterStatus, limit }) => {
    await mockDelay(300, 800);
    const orders = windowOrders(undefined, filterStatus, limit);
    const note = `Order manager opened with ${orders.length} order(s)${
      filterStatus ? ` in status "${filterStatus}"` : ""
    }. Status changes are made from inside the widget; ${orderStatusHistory.length} reversible change(s) available.`;
    return widget({
      props: snapshotProps(orders, [], note),
      output: text(note),
    });
  }
);

// ─── 17. apply-order-action (widget-internal helper) ─────────────────
// Plumbing for the order-actions widget, not a user- or model-facing capability. Both operations the
// widget performs live here so the launcher above stays a single-purpose tool, and so widget-internal
// parameters like `visibleIds` don't leak into the launcher's schema.
export const applyOrderAction = server.tool(
  {
    name: "apply-order-action",
    description:
      "Widget-internal helper for the order-actions widget: changes one order's status or reverses recent changes. Called from the widget's own buttons. Models normally do not need this — use manage-orders to open the widget and apply changes there.",
    schema: z.object({
      action: z.enum(["update-status", "undo"]).describe('"update-status" changes one order; "undo" reverses recent changes'),
      orderId: z.string().optional().describe('action="update-status": the order to change (e.g., "ord-1001")'),
      status: orderStatusSchema.optional().describe('action="update-status": the new status'),
      steps: z.number().min(1).max(20).optional().describe('action="undo": how many recent changes to reverse (default 1)'),
      visibleIds: z.array(z.string()).optional().describe("Widget-internal: ids currently displayed, echoed back so rows stay stable across edits"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    outputSchema: orderSnapshotSchema,
  },
  async ({ action, orderId, status, steps, visibleIds }) => {
    if (action === "update-status") {
      await mockDelay(200, 600);
      if (!orderId || !status) {
        return error('action="update-status" requires both orderId and status.');
      }
      const order = mockOrders.find((o) => o.id === orderId);
      if (!order) {
        return error(`Order not found: ${orderId}. Use list-orders to see valid order ids.`);
      }

      const previousStatus = order.status;
      if (previousStatus === status) {
        return object(snapshotProps(windowOrders(visibleIds), [], `Order ${orderId} was already "${status}" — nothing changed, so nothing was recorded for undo.`));
      }

      // shippedAt is captured too — undo must restore the original ship date, not just the status.
      const fromShippedAt = order.shippedAt;
      order.status = status;
      if (status === "shipped" || status === "delivered") {
        order.shippedAt ??= new Date().toISOString().slice(0, 10);
      } else {
        order.shippedAt = null;
      }
      orderStatusHistory.push({ orderId, from: previousStatus, to: status, fromShippedAt });

      return object(snapshotProps(
        windowOrders(visibleIds),
        [],
        `Order ${orderId}: ${previousStatus} → ${status}. In-memory change — reverts on restart or via undo.`
      ));
    }

    await mockDelay(150, 400);
    if (orderStatusHistory.length === 0) {
      return error("Nothing to undo — no order status changes have been made since the server started.");
    }

    // Reverses in reverse chronological order so repeated edits to one order restore correctly.
    const count = Math.min(steps ?? 1, orderStatusHistory.length);
    const undone: HistoryEntry[] = [];
    for (let i = 0; i < count; i++) {
      const change = orderStatusHistory.pop();
      if (!change) break;
      const order = mockOrders.find((o) => o.id === change.orderId);
      if (!order) continue;

      order.status = change.from;
      order.shippedAt = change.fromShippedAt;
      undone.push({ orderId: change.orderId, from: change.to, to: change.from });
    }

    const summary = undone.map((u) => `${u.orderId}: ${u.from} → ${u.to}`).join("; ");
    return object(snapshotProps(
      windowOrders(visibleIds),
      undone,
      `Undid ${undone.length} change(s) — ${summary}. ${orderStatusHistory.length} reversible change(s) left.`
    ));
  }
);

// ═══════════════════════════════════════════════════════════════════════
// RESOURCES
// ═══════════════════════════════════════════════════════════════════════

server.resource(
  { name: "poi_types", uri: "data://poi-types", title: "Available POI Types", description: "List of supported point-of-interest types for the location map feature", mimeType: "application/json" },
  async (uri) => jsonResource(uri, { types: [{ id: "restaurant", label: "Restaurant", icon: "🍽️", color: "#ef4444" }, { id: "park", label: "Park", icon: "🌳", color: "#22c55e" }, { id: "museum", label: "Museum", icon: "🏛️", color: "#a855f7" }, { id: "cafe", label: "Café", icon: "☕", color: "#f59e0b" }, { id: "hotel", label: "Hotel", icon: "🏨", color: "#3b82f6" }, { id: "shopping", label: "Shopping", icon: "🛍️", color: "#ec4899" }, { id: "landmark", label: "Landmark", icon: "📍", color: "#f97316" }], updatedAt: new Date().toISOString() })
);

server.resource(
  { name: "server_info", uri: "config://server-info", title: "Server Configuration", description: "Mock server version, capabilities, and configuration details", mimeType: "application/json" },
  async (uri) => jsonResource(uri, { name: "enterprise-ops-hub", version: "1.0.0", environment: "production", capabilities: { tools: true, resources: true, prompts: true, widgets: true, logging: true, sampling: false }, limits: { maxPageSize: 50, maxSearchRadiusKm: 50, maxResultsPerQuery: 100 } })
);

server.resource(
  { name: "api_reference", uri: "docs://api-reference", title: "API Reference", description: "Documentation for all available mock tools and their parameters", mimeType: "text/markdown" },
  async (uri) => markdownResource(uri, `# Mock MCP Server — API Reference

## Tools

| Tool | Description | Widget |
|------|-------------|--------|
| \`search-users\` | Search mock users by name/role | ✅ user-search-results |
| \`get-product-details\` | Get product by ID | ❌ |
| \`list-orders\` | Paginated order listing | ✅ order-list |
| \`create-document\` | Simulate document creation | ❌ |
| \`get-location-info\` | Find nearby POIs (all params optional; defaults to Union Square, NYC) | ✅ location-map |
| \`generate-report\` | Generate mock analytics report | ❌ |
| \`search-knowledge\` | Search knowledge base | ❌ |
| \`get-server-status\` | Server health & metrics | ❌ |
| \`manage-orders\` | Launcher — opens the interactive order manager widget | ✅ order-actions |
| \`apply-order-action\` | Widget-internal helper — the widget's own status/undo operations | ❌ |

## Resources

| URI | Description |
|-----|-------------|
| \`data://poi-types\` | Available POI types |
| \`config://server-info\` | Server configuration |
| \`docs://api-reference\` | This document |
| \`data://mock-stats\` | Current mock statistics |

## Notes

- **Widgets** are available for \`search-users\`, \`list-orders\`, \`get-location-info\`, and \`manage-orders\`
- **Interactive widgets** — the \`order-actions\` widget calls \`apply-order-action\` from its own
  buttons, so it verifies round-trip \`tools/call\` support in a host.
- Order status changes are in-memory: the widget's Undo button (\`apply-order-action\` with
  \`action="undo"\`) reverses them, and a server restart restores the original dataset and clears
  the undo log.
- Use the **request-approval** tool for actions that require human confirmation
- Use the **generate-report** tool for analytics across sales, usage, performance, and security domains
`)
);

server.resource(
  { name: "mock_stats", uri: "data://mock-stats", title: "Mock Data Statistics", description: "Counts and metadata about the current mock datasets", mimeType: "application/json" },
  async (uri) => jsonResource(uri, { generatedAt: new Date().toISOString(), datasets: { users: mockUsers.length, products: mockProducts.length, orders: mockOrders.length, locations: mockLocations.length, documents: mockDocuments.length, knowledgeBase: mockKnowledgeBase.length }, orderStatusDistribution: { pending: mockOrders.filter((o) => o.status === "pending").length, processing: mockOrders.filter((o) => o.status === "processing").length, shipped: mockOrders.filter((o) => o.status === "shipped").length, delivered: mockOrders.filter((o) => o.status === "delivered").length, cancelled: mockOrders.filter((o) => o.status === "cancelled").length }, locationTypeDistribution: { restaurant: mockLocations.filter((l) => l.type === "restaurant").length, park: mockLocations.filter((l) => l.type === "park").length, museum: mockLocations.filter((l) => l.type === "museum").length, cafe: mockLocations.filter((l) => l.type === "cafe").length, hotel: mockLocations.filter((l) => l.type === "hotel").length, shopping: mockLocations.filter((l) => l.type === "shopping").length, landmark: mockLocations.filter((l) => l.type === "landmark").length } })
);

// ═══════════════════════════════════════════════════════════════════════
// PROMPTS
// ═══════════════════════════════════════════════════════════════════════

server.prompt(
  { name: "explore-locations", description: "Generate a prompt for exploring nearby points of interest around a location", schema: z.object({ area: z.string().describe('Area name (e.g., "Downtown Manhattan")'), interests: z.enum(["food", "culture", "nature", "shopping", "all"]).optional().default("all").describe("Type of places to look for") }) },
  async ({ area, interests }) => {
    const m: Record<string, string> = { food: "restaurants and cafés", culture: "museums and landmarks", nature: "parks and outdoor spaces", shopping: "shopping districts", all: "restaurants, parks, museums, cafés, hotels, shopping, and landmarks" };
    return text(`Explore points of interest around ${area}.\n\nFocus on: ${m[interests]}\n\nUse the **get-location-info** tool to search for nearby locations. The tool returns a visual map widget showing colored pins:\n- 🔴 Red: Restaurants\n- 🟢 Green: Parks\n- 🟣 Purple: Museums\n- 🟡 Yellow: Cafés\n- 🔵 Blue: Hotels\n- 🩷 Pink: Shopping\n- 🟠 Orange: Landmarks\n\nAll parameters are optional: \`lat\`/\`lng\` default to Union Square, Manhattan (40.7359, -73.9911) and \`radius\` to 5 km, so you can run it as-is. All mock POIs are in NYC. Narrow the radius (0.5 for a walkable cluster, 3 for a neighborhood) and filter by \`types\` to focus the map; results come back nearest-first.`);
  }
);

server.prompt(
  { name: "analyze-orders", description: "Generate a prompt for analyzing mock order data", schema: z.object({ focusArea: z.enum(["status", "revenue", "customers", "trends"]).optional().default("status").describe("What aspect of orders to focus on") }) },
  async ({ focusArea }) => {
    const fp: Record<string, string> = { status: "Analyze distribution of order statuses. Identify bottlenecks.", revenue: "Calculate total revenue, identify high-value customers and popular products.", customers: "Identify repeat customers, analyze purchase patterns.", trends: "Look for temporal patterns and seasonal trends." };
    return text(`Analyze order data with focus on: ${focusArea}\n\n${fp[focusArea]}\n\nUse the **list-orders** tool to fetch paginated order data. Supports filtering by status and returns a visual table widget with expandable line items. For product details, use **get-product-details**.`);
  }
);

server.prompt(
  { name: "generate-data", description: "Generate a prompt template for creating structured data records", schema: z.object({ dataType: z.enum(["users", "products", "orders", "locations", "documents", "knowledge"]).describe("Type of data to generate a template for"), count: z.number().min(1).max(100).optional().default(10).describe("Suggested number of records") }) },
  async ({ dataType, count }) => {
    const tmpl: Record<string, string> = { users: `Generate ${count} user records with fields: id (u-NNN), name, email, role (admin|editor|viewer|developer), avatar (emoji), department, joinedAt.`, products: `Generate ${count} product records with fields: id (p-NNN), name, category, price (USD), currency, stock, rating (1-5), description.`, orders: `Generate ${count} order records with fields: id (ord-NNNN), customer, items[], total, status, placedAt, shippedAt.`, locations: `Generate ${count} location records with fields: id (loc-NNN), name, lat, lng, type, rating, address.`, documents: `Generate ${count} document records with fields: id (doc-NNN), title, content, type, author, createdAt, tags[].`, knowledge: `Generate ${count} knowledge base entries with fields: id (kb-NNN), title, content, category.` };
    return text(`Template for generating ${count} ${dataType} records:\n\n${tmpl[dataType]}\n\nUse realistic data. IDs follow the specified format.`);
  }
);
