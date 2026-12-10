# Server Capabilities

English | [简体中文](./server-capabilities_zh.md)

> 17 tools · 9 resources (4 data + 5 interactive widgets) · 3 prompts  
> Built for testing [mcpapps-bridge](https://github.com) with Hermes and other MCP clients.

---

## Use Cases

### AI-Powered Enterprise Assistant

Equip your AI agent with direct access to company data. Ask natural language questions like:

- *"Find all developers in the Engineering team"* → `search-users` tool with role filter and visual user cards
- *"Show me shipped orders from this week"* → `list-orders` tool with paginated table and status badges
- *"What's our top-selling product?"* → `get-product-details` across the catalog with ratings and inventory data
- *"Generate a sales report for Q4"* → `generate-report` with revenue, conversion, and customer metrics

### Location-Based Decision Making

The `get-location-info` tool + `location-map` widget delivers an interactive point-of-interest explorer:

- *"Find restaurants near the conference venue"* → visual map with colored pins by POI type
- *"Are there any parks close to the hotel?"* → filtered by park type, with ratings and addresses
- Filter by restaurant, park, museum, café, hotel, shopping, or landmark — adjust radius from 0.01 to 50 km

Results are the **nearest matches first**, capped at 8. Every argument is optional: `lat`/`lng`
default to Union Square, Manhattan (`40.7359, -73.9911`) and `radius` defaults to 5 km, so the tool
can be executed with no arguments at all. All mock POIs are in NYC and sit within ~6 km of that
default, so larger radii converge on the full set. See
[Location Search Defaults](#location-search-defaults-get-location-info).

### Workflow Automation with Approvals

The server supports human-in-the-loop elicitation workflows:

- **Approval gates** — `request-approval` tool presents confirmation dialogs for sensitive actions (deploy, delete, grant access)
- **Feedback collection** — `collect-feedback` tool gathers structured ratings and comments from users
- **Text summarization** — `summarize-text` delegates to the client's LLM for on-demand summarization via the sampling protocol

### Real-Time Operations Dashboard

Monitor system health through the agent:

- `get-server-status` — uptime, request volume, active connections, CPU/memory usage
- `list-client-capabilities` — introspect what the connected client supports (roots, sampling, elicitation, apps)
- `get-user-context` — retrieve the current user's locale, timezone, and location for personalized responses

### Knowledge Management

- `search-knowledge` — full-text search across the knowledge base (account, API, and general categories)
- `create-document` — create reports, memos, guides, or specs with tag-based categorization
- Resources provide structured reference data: POI type catalog, server configuration, API docs, dataset statistics, and interactive visual widgets

---

## Architecture

```
                    stdio / HTTP                    stdio / HTTP
  Hermes Agent  ─────────────────→  mcpapps-bridge  ─────────────────→  Mock MCP Server
  (limited host)                                              (full capabilities)
```

The bridge forwards MCP protocol messages between Hermes and the mock server.  
Tools marked with 🧪 test whether the bridge correctly handles specific `ClientCapabilities`.

---

## Tools (17)

### Base CRUD (8 tools)

| # | Tool | Category | Description |
|---|------|----------|-------------|
| 1 | `search-users` | People | Search mock users by name, role, or department |
| 2 | `get-product-details` | Catalog | Get detailed product info, stock, and ratings by ID |
| 3 | `list-orders` | Orders | Paginated order listing with status filter |
| 4 | `create-document` | Content | Simulate document creation (report, memo, guide, spec) |
| 5 | `get-location-info` | Location | Find nearby POIs around a lat/lng coordinate (all params optional — defaults to Union Square, NYC) |
| 6 | `generate-report` | Analytics | Generate mock reports (sales, usage, performance, security) |
| 7 | `search-knowledge` | Content | Full-text search the mock knowledge base |
| 8 | `get-server-status` | DevOps | Mock server health, uptime, and resource metrics |

### Interactive Widget Tools (2 tools)

Unlike the other widgets (populated by a tool, then read-only), `order-actions` sends work back to
the server: every button press inside the widget performs a `tools/call`. The surface is split so
widget plumbing never mixes with the tool a model is meant to reach for:

| # | Tool | Category | Description |
|---|------|----------|-------------|
| 9 | `manage-orders` | Orders | **Launcher.** Opens the widget; `readOnlyHint: true`; optional `filterStatus` and `limit` |
| 10 | `apply-order-action` | Orders | **Widget-internal helper.** Performs the mutations the widget's buttons trigger |

Keeping them apart means the launcher's schema stays clean — an agent opening the widget only ever
sees `filterStatus` and `limit`, while widget-only parameters live on the helper:

| Tool | Parameters | Called by |
|------|-----------|-----------|
| `manage-orders` | `filterStatus`, `limit` | agent / user |
| `apply-order-action` | `action` (`update-status` \| `undo`), `orderId`, `status`, `steps`, `visibleIds` | the widget's own buttons |

Only `manage-orders` carries the `ui/resourceUri` metadata, so only it renders the widget; the helper
returns plain data. Both return the **same snapshot** — `orders`, `total`, `history`, `historyDepth`,
`undone`, `note` — so the widget replaces its state wholesale instead of patching rows and deriving
history locally. Two widget-driven details:

- **`visibleIds`** — the widget echoes the ids on screen, and mutations return exactly those rows.
  Without it, updating the last "pending" order out of a status-filtered view would make the row
  vanish and the Undo button unreachable for it. This is also the parameter that motivated the split:
  MCP `inputSchema`s are flat, so the only way to keep it off the agent-facing tool is a second tool.
- **Reverse-chronological unwind** — undo pops the log newest-first and restores each order's
  previous status **and** its previous `shippedAt`. That ordering matters when one order was edited
  repeatedly: undoing `cancelled → delivered → shipped` lands on the exact pre-edit state.

Error handling: a missing `orderId`/`status`, an unknown order, or undoing an empty log all return
`isError: true`. A no-op change (setting a status an order already has) succeeds but is **not**
recorded for undo.

### Interactive State and Reset Semantics

Because this is a mock, mutated order state is process-local:

| Event | Order data | Undo history | Why |
|-------|-----------|--------------|-----|
| Tool call / widget button | changes | grows | In-memory mutation of the shared `mockOrders` array |
| `apply-order-action` (`action="undo"`) | reverts | shrinks | Pops entries off the log |
| Dev-mode code edit (HMR on `src/server.ts`) | **survives** | **survives** | HMR keeps the live `MCPServer` instance, and `mockOrders` lives in the separate `@mock-mcp/shared` module, which is not re-imported |
| Server restart (`stop` + `start`, or `run`) | **resets** | **cleared** | New process → fresh module graph |
| Multi-worker mode (`--workers N`) | **diverges per worker** | **diverges per worker** | Each worker is its own process with its own copy |

Use the widget's Undo button (or `apply-order-action` with `action="undo"`) to roll a scenario back
without restarting the server.

### Bridge Capability Tests (7 tools) 🧪

Each tool gracefully degrades when the bridge does not forward the required capability.

| # | Tool | Capability | Behavior when unsupported |
|---|------|-----------|--------------------------|
| 11 | `list-roots` | `roots` | Returns `supported: false` with diagnostic note |
| 12 | `request-approval` | `elicitation` | Returns `approved: false` with diagnostic note |
| 13 | `collect-feedback` | `elicitation` | Returns `supported: false` with diagnostic note |
| 14 | `summarize-text` | `sampling` | Returns `supported: false`; also catches client rejection |
| 15 | `list-client-capabilities` | `capabilities` | Always works — shows what bridge actually forwards |
| 16 | `get-user-context` | `user context` | Returns `user: null` if identity not forwarded |
| 17 | `audit-warehouse-inventory` | `progress` | Runs silently unless the client sends a progress token |

---

## Capability Details

### Roots (`list-roots`)

Calls `server.listRoots()` to retrieve filesystem roots the client has shared. If the bridge forwards `roots` capability, Hermes can expose host directories to the server.

### Elicitation (`request-approval`, `collect-feedback`)

Server sends a form to the client for user interaction:
- **`request-approval`** — boolean approval + optional reason. Use for deploy gates, delete confirmations, access grants.
- **`collect-feedback`** — numeric rating (1-5) + optional comment. Use for UX surveys, feature feedback.

If the bridge forwards `elicitation`, Hermes can present forms to the user and return responses.

### Sampling (`summarize-text`)

Server delegates LLM work to the client via `ctx.sample()`. The mock server sends text + target length, the client's LLM returns a summary. Includes error handling for client rejection of sampling requests.

### Capabilities Introspection (`list-client-capabilities`)

Returns the full `ClientCapabilities` object, client info (name, version), and user identity. Useful for debugging: compare what the bridge advertises vs what Hermes expects. Also reports `supportsApps` status.

### User Context (`get-user-context`)

Returns `ctx.client.user()` — subject, locale, timezone, location. Verifies the bridge forwards the host's user identity.

### Progress (`audit-warehouse-inventory`)

Audits a warehouse's counted stock against the product catalogue in batches — a genuinely slow
operation, because each batch waits on that site's warehouse system. It returns the discrepancy list
plus totals, and reports one progress step per batch.

`batchSize` doubles as a **duration knob**. A batch is one bulk WMS transaction, and every scanned SKU
is de-duplicated against the rest of its batch, so per-SKU verification cost grows with the batch:
runtime ≈ `SKUs × batchSize × 40 ms`. With the 12 mock products that is roughly:

| `batchSize` | Batches | Runtime |
|---|---|---|
| 1 | 12 | ~0.5 s |
| 4 (default) | 3 | ~1.9 s |
| 6 | 2 | ~2.9 s |
| 12 | 1 | ~5.8 s |

Pick a large batch to exercise long-running-task handling (progress, timeouts, cancellation) and a
small one to keep the round trip quick. Narrowing `category` also shortens the run, because fewer SKUs
are scanned.

Progress is **opt-in and off by default** (2026-07-28 semantics): without a `progressToken` in the
`_meta` of `tools/call`, no `notifications/progress` is emitted and the call returns a plain JSON
body. The tool never emits `notifications/message`, so a request carrying only
`io.modelcontextprotocol/logLevel` stays on the JSON path.

### Location Search Defaults (`get-location-info`)

`get-location-info` is meant to be runnable by hand before an agent ever touches it, so nothing is
required and every parameter carries an inline hint:

| Parameter | Required | Default | Hint shown in the client |
|-----------|----------|---------|--------------------------|
| `lat` | no | `40.7359` | Latitude of the search center. Default 40.7359 (Union Square, Manhattan)… |
| `lng` | no | `-73.9911` | Longitude of the search center. Default -73.9911 (Union Square, Manhattan). |
| `radius` | no | `5` | Search radius in km (0.01–50)… Try 0.5 for a walkable cluster, 3 for a neighborhood. |
| `types` | no | all 7 | Restrict to specific POI types, e.g. `["restaurant","cafe"]`. |

`required` is empty, and inspectors that render MCP defaults pre-fill `40.7359 / -73.9911 / 5`, so
"Execute" works immediately. The defaults are chosen because every mock POI is in NYC and all 15 sit
within ~6 km of Union Square:

| Radius | POIs in range |
|--------|---------------|
| 1 km | 3 |
| 3 km | 9 |
| 5 km (default) | 13 |
| above ~6 km | all 15 |

Results are filtered by `radius` and sorted **nearest first**, capped at 8 (`inRadius` reports how
many were in range, so the widget can say "8 of 13 nearest shown"). An out-of-range center or a
too-small radius returns an empty set with a hint instead of failing:

> Nothing found — widen the radius, drop the type filter, or use coordinates near NYC (e.g. 40.7359, -73.9911).

---

## Resources (9)

### Static Data Resources

| URI | Type | Description |
|-----|------|-------------|
| `data://poi-types` | `application/json` | POI type catalog with icons, labels, and colors |
| `config://server-info` | `application/json` | Server version, capabilities, and configuration limits |
| `docs://api-reference` | `text/markdown` | Markdown API reference for all tools and parameters |
| `data://mock-stats` | `application/json` | Live dataset counts and distribution breakdowns |

### Visual Widget Resources

Widgets follow the MCP `ui://` URI scheme (`ui://widget/{name}.html`). Unlike static resources that return raw content, widget resources deliver interactive React-based UIs rendered directly in the MCP client. Each widget is dual-registered as both an MCP tool and a resource — tools populate them with data, and `ui://` URIs provide direct resource access.

| URI | Widget | Triggered By | Visual |
|-----|--------|-------------|--------|
| `ui://widget/user-search-results.html` | **User Search Results** | `search-users` | Role-badged user cards with avatars, departments, and join dates |
| `ui://widget/order-list.html` | **Order List** | `list-orders` | Paginated table with color-coded status badges, expandable line items |
| `ui://widget/order-actions.html` | **Order Manager** | `manage-orders` | Interactive order cards — buttons call the `apply-order-action` helper with `action="update-status"` / `action="undo"`, plus an "Ask AI" follow-up button |
| `ui://widget/location-map.html` | **Location Map** | `get-location-info` | CSS grid map with colored POI pins, clickable details with ratings and addresses |

### Widget Interactivity Reference

| Widget | Client-side | Round-trip to server |
|--------|-------------|----------------------|
| `user-search-results` | — | — |
| `order-list` | Expand/collapse line items | — |
| `location-map` | Pin selection, hover | — |
| `order-actions` | Per-row busy state, inline feedback, reversible change log | `apply-order-action` with `action="update-status"` / `action="undo"` (**widget → `tools/call`**), `sendFollowUpMessage` (Ask AI) |
| `product-search-result` | Favorites, display mode, accordion | `useCallTool`, `setState`, `sendFollowUpMessage` (template widget, not exposed as a tool) |

`order-actions` is the widget to use when validating that a host really implements the MCP Apps
bridge: if the buttons do nothing, the host is rendering HTML without wiring `tools/call` back to
the server.

### Widget → Host vs Widget → Server

Two widget buttons can look identical but travel different paths. Both leave the iframe the same way
(`window.parent.postMessage`, i.e. the MCP Apps JSON-RPC bridge), and the **host** is what decides
where each request goes:

| Widget action | Bridge method | Host behaviour | Reaches the MCP server? |
|---------------|---------------|----------------|-------------------------|
| Status button / Undo | `tools/call` | Proxies to the MCP server, returns the tool result to the widget | **Yes** |
| "Ask AI" (`sendFollowUpMessage`) | `ui/message` | Injects the message into the conversation as a `role: "user"` turn and starts a new LLM turn | **No** |
| `ui/open-link`, `ui/request-display-mode` | host request | Handled entirely by the host UI | **No** |
| Expand/collapse, pin selection | — (plain React state) | Nothing leaves the iframe | **No** |

So `sendFollowUpMessage` is not a tool call and not an MCP request: the server never learns it
happened. It is the widget asking the *host* to speak on its behalf. Practical consequences:

- The server cannot log it, intercept it, or require approval for it — it only travels as far as the host.
- Whether anything useful happens depends on the host having an LLM. The inspector does not, so it
  surfaces the message as a **Widget follow-up** notification instead of generating a reply.
- Confirmed empirically: clicking **Ask AI** produces a follow-up notification and **no** `tools/call`
  line in the server log (only the periodic `HEAD /mcp` health poll), whereas status/Undo buttons each
  log a `tools/call: apply-order-action`.

The `ui/message` content shape follows SEP-1865: a single content block or an array of blocks, sent
with `role: "user"`.

---

## Prompts (3)

| Prompt | Purpose |
|--------|---------|
| `explore-locations` | Guided template for POI discovery workflows |
| `analyze-orders` | Template for order data analysis (status, revenue, customers, trends) |
| `generate-data` | Template for creating structured data records |

---

## Mock Data

All data is static and fake. Every tool introduces a simulated delay (100ms–2500ms with random jitter) to mimic real API latency. No real APIs or databases are used.

| Dataset | Count | Description |
|---------|-------|-------------|
| Users | 12 | Roles: admin, developer, editor, viewer — across Engineering, Design, Platform, Marketing, Content, Research |
| Products | 12 | Electronics, furniture, accessories — with pricing, stock, ratings, and descriptions |
| Orders | 12 | All statuses: pending → processing → shipped → delivered + cancelled |
| Locations | 15 | NYC restaurants, parks, museums, cafés, hotels, shops, landmarks with lat/lng |
| Documents | 8 | Reports, memos, guides, specs — with tag-based categorization |
| Knowledge Base | 8 | Account, API, and general articles — full-text searchable |

Order statuses changed through the widget are held in memory only. Use **Undo** in the
widget (or call `apply-order-action` with `action="undo"`) to roll a scenario back without restarting; restarting the
server also restores the original dataset and clears the undo log. See
[Interactive State and Reset Semantics](#interactive-state-and-reset-semantics) for the full matrix,
including how dev-mode HMR and multi-worker mode behave.

---

## Testing Widgets in the Inspector

The bundled inspector (`@mcp-use/inspector`, shipped with `mcp-use dev` / `mcp-use build`) renders
widgets in an iframe and implements the MCP Apps host side, so interactivity can be exercised
without a separate host:

1. `pnpm dev:v1`, then open <http://localhost:8760/inspector>.
2. Go to **Tools**, pick `manage-orders`, and press **Execute**.
3. The response panel switches to **Component (MCP Apps)** and renders the widget in an iframe.
   **Raw JSON** shows the same response as data.
4. Press a status button inside the widget — the server log shows a `tools/call: apply-order-action`
   entry and the row updates in place. The button reads `↩︎ Undo (1)` and a "Recent changes" list appears.
5. Press **Undo** — the server log shows another `tools/call: apply-order-action` entry, the row reverts, and
   the button goes back to a disabled `↩︎ Undo`. Until you make a change, Undo starts disabled.
6. Press **Ask AI** — the inspector raises a **Widget follow-up** notification containing the message
   the widget asked the conversation to handle.

The inspector has no LLM attached, so `sendFollowUpMessage` surfaces as a notification rather than
producing an assistant reply. That is expected; a real host would instead start a new turn.

The inspector ships with dev mode only. Production runs skip it — rebuild with
`mcp-use build --with-inspector` to include it. Widgets are served in both modes, at
`/mcp-use/widgets/<name>`.
