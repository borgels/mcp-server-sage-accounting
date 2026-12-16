# mcp-server-sage-accounting

A [Model Context Protocol](https://modelcontextprotocol.io) server for [Sage Accounting](https://www.sage.com/en-gb/sage-business-cloud/accounting/) (formerly Sage Business Cloud Accounting), the online accounting software for small businesses in the UK and Ireland. It lets Claude, or any other MCP-capable assistant, answer questions about a business (what customers owe, what is due to suppliers, the trial balance, the bank) and, when changes are turned on, do the everyday work of a bookkeeper in it.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Sage. It uses only Sage's public Accounting API (v3.1).

- **Reads by default.** Changes run only when you turn them on.
- **Never the risky parts.** Only drafts are deleted, with the status checked right before. Nothing is ever voided. The chart of accounts, tax rates, bank accounts, users and settings are read only, bank details are neither shown nor sent, and no tool pays anyone.
- **The financial year, not the calendar year.** Every total that runs over a year takes the year from the business's own financial settings, including a first year of up to 18 months.
- **The right business.** Every request carries `X-Business`, and the person can see and choose between all the businesses they have in Sage.
- **Built to be run for others.** Nothing is stored, the secrets are kept out of errors, logs and results, and a host can embed the tools.

## What you can ask

The answers below are shortened. The businesses and numbers are made up.

**"Which customers are more than 60 days late?"**
> 2 customers owe £5,190.00 older than 60 days: Harwick Joinery Ltd £3,350.00 and Pembury Garden Rooms £1,840.00.

Uses `sage_receivables_aging` (or `sage_customer_balances`).

**"What do we owe suppliers, and what falls due next week?"**
> £4,812.40 to 6 suppliers. Due 21 to 27 December: Quillfield Timber Merchants £620.00.

Uses `sage_supplier_balances` and `sage_list_purchase_invoices`.

**"Show me the trial balance at the end of the third quarter."**
> Trial balance 1 January to 30 September 2026 (the financial year so far): debits and credits £182,440.10 each.

Uses `sage_get_trial_balance`.

**"Invoice Harwick Joinery for 12 hours of fitting at £45, and record the £200 they paid on SI-104."**
> Invoice SI-118 for Harwick Joinery, 12 × £45.00 plus VAT, due in 30 days. £200.00 recorded on SI-104 in the Current Account; £340.00 still open.

Uses `sage_create_sales_invoice` and `sage_record_contact_payment`.

**"What has gone through the bank since the last reconciliation?"**
> 14 entries in the Current Account since the statement of 30 November.

Uses `sage_list_unreconciled`.

## Tools

Read tools (on by default):

| Tool | Purpose |
|---|---|
| `sage_check_connection` | Whether the connection works, and why not (no access in Sage, no permission, no subscription, unknown business). |
| `sage_list_businesses`, `sage_get_business` | The person's businesses; the financial year, currency and VAT scheme of the one in use. |
| `sage_receivables_aging` | Aged receivables per customer in buckets from the due date, with the overdue invoices. |
| `sage_customer_balances`, `sage_supplier_balances` | What each customer owes and what is owed to each supplier, open credit notes netted. |
| `sage_get_trial_balance` | The trial balance for dates, or for the current or previous financial year. |
| `sage_list_ledger_entries` | Ledger entries for an account and period, with filters by amount. |
| `sage_list_bank_accounts`, `sage_list_unreconciled` | Bank accounts with balances; entries since the last bank reconciliation. |
| `sage_list_contacts`, `sage_get_contact` | Customers and suppliers (bank details are left out). |
| `sage_list_sales_quotes`, `sage_get_sales_quote` | Quotes (or estimates). |
| `sage_list_sales_invoices`, `sage_get_sales_invoice`, `sage_list_sales_credit_notes` | Sales invoices and credit notes with due-date and open filters and sums per currency. |
| `sage_list_purchase_invoices`, `sage_get_purchase_invoice` | Purchase invoices, also those due in a given week. |
| `sage_list_ledger_accounts`, `sage_list_tax_rates`, `sage_list_products` | The chart of accounts, tax rates, products and services (read only). |
| `sage_list_vat_returns` | VAT returns and draft returns. A user who may read only drafts in Sage gets the drafts, and the answer says what is not shown. |

Change tools (with `SAGE_ENABLE_WRITES=true`):

| Tool | Purpose |
|---|---|
| `sage_select_business` | Work in another of the person's businesses. It changes no data in Sage, but decides where later changes land, so it counts as a change. |
| `sage_create_customer`, `sage_update_customer` | Create and change customers (never bank details). |
| `sage_create_supplier`, `sage_update_supplier` | Create and change suppliers (never bank details). A host can give a role customers without suppliers. |
| `sage_create_sales_quote`, `sage_update_sales_quote`, `sage_convert_quote_to_invoice` | Quotes; mark them accepted or declined; turn one into an invoice (a draft by default). |
| `sage_create_sales_invoice`, `sage_update_sales_invoice`, `sage_release_sales_invoice` | Sales invoices, a draft by default; change the due date, reference or notes; release a draft. |
| `sage_create_sales_credit_note`, `sage_release_sales_credit_note` | Sales credit notes. |
| `sage_create_purchase_invoice`, `sage_release_purchase_invoice`, `sage_create_purchase_credit_note` | Enter a supplier's invoice (posted, or a draft to release later) or credit note. An invoice with the same supplier reference is not entered twice. |
| `sage_record_contact_payment` | Record in the books that a customer has paid or a supplier was paid, against open invoices of that contact. No money moves. |
| `sage_create_journal` | Post a balanced journal. |
| `sage_create_product`, `sage_update_product` | Products and their prices. |
| `sage_attach_file` | Attach a PDF or image to an invoice, credit note, quote, contact or journal. |
| `sage_delete_draft_sales_quote`, `sage_delete_draft_sales_invoice`, `sage_delete_draft_sales_credit_note`, `sage_delete_draft_purchase_invoice` *(destructive)* | Delete a draft, after reading its status right before. Anything issued is refused. |

Never sent, by any tool: a void, a change to the chart of accounts, tax rates, financial or business settings, bank accounts, users or opening balances, bank details on a contact, and a delete of anything that is not a draft. The client refuses any write outside a fixed list of paths and methods (`ALLOWED_WRITES` in `src/sage/client.ts`), and any write body that holds a bank-detail field.

The aggregates, lists and lookups answer in a fixed form (an MCP output schema): amounts as strings with two decimals, dates as ISO 8601, a value Sage did not give as `null`.

### How it behaves

- **The business.** Sage's API needs an `X-Business` header on every request. The server sends the configured business (`SAGE_BUSINESS_ID`), else the user's only business, else the lead business. `sage_select_business` switches to another of the user's businesses for the rest of the session; an embedding host can limit which businesses may be chosen. It counts as a change, so a server without changes turned on works in one business: set `SAGE_BUSINESS_ID` (or `businessId` in the gateway) to the one it should read.
- **Financial years.** `financial_settings.year_end_date` and `accounts_start_date` decide the year. The current year is the one that holds today (London time). A year runs twelve months back from its end, unless the accounts start within 18 months of the end: then it is taken as a long or short first year, and the answer says so (`fromAccountsStart`), because Sage gives the day the business started in Sage, not the start of its first accounting period; give `fromDate` when that differs. A trial balance asked "to 30 September" starts at the start of that financial year. A user who may not read the settings in Sage (sales or contacts access only) is still connected; the balances leave out the currency, and summaries over a year ask for dates.
- **Lines and VAT.** A line's ledger account comes from the input, else the product or service, else the contact, else the business default. VAT is added only when the business is VAT registered: the given rate, else the account's when Sage fixes it for the account (rent, insurance, wages), else the product's or contact's, else the account's own default, else the standard rate. When it cannot be read whether the business is registered, no rate is guessed. Net, tax and total are computed in pence.
- **Retries and idempotency.** Every create (not an attachment, where Sage does not support it) carries an `idempotency_id`, which Sage keeps for 7 days, so it is sent again after a timeout, a broken connection or a 5xx. Reads are retried the same way; other changes only after 429. When a change still has no answer, the error says it may have been carried out, and for a create it gives a `retryKey`: the same call repeated with that key and the same values sends the same idempotency id, so Sage carries it out at most once. The key is bound to the tool and its values: with other values, or made up, it is refused. The error comes after `maxAttempts` attempts of up to `timeoutMs` each, plus waits of at most `retryBudgetMs`: by default 3 × 30 s + 10 s. A host whose AI client gives up sooner should set them lower, for example `timeoutMs: 15000` and `maxAttempts: 3` (about 55 s at most), so the person gets the answer with the key. A 401 renews the access token once and sends the request again: Sage did nothing with it.
- **Not reconciled yet** is an approximation. Sage's API has no reconciled flag per transaction; `sage_list_unreconciled` gives the ledger entries on the bank account after the last bank reconciliation's statement date (or from the start of the financial year when there is none), and says so in its answer.
- **Errors.** An error gives the HTTP status, Sage's error code from a fixed list (`MultiUserAccessDenied`, `RecordInvalid`, ...), the field from a fixed list, and a few known messages. Never Sage's free text, which can hold names and email addresses.

### What we learnt from other Sage integrations

Before writing the server we looked at the other ways to reach Sage Accounting: Zapier, Activepieces, StackOne, CData's (archived) connector and a community PHP MCP server.

- **Choosing the business is the common gap.** Most take the first business, or need one per connection, and Activepieces sends no `X-Business` at all. Here it is always sent and can be chosen.
- **Refresh tokens rotate.** Each renewal returns a new refresh token and the old one stops working. The renewal is done once at a time per instance, and nothing is sent to Sage until the host has kept the new token (or it is written back to `SAGE_REFRESH_TOKEN_FILE`); when the host cannot keep it, the call fails and nothing is sent.
- **Nobody answers the bookkeeper's questions.** The others offer one action per endpoint; none has aged receivables, balances per contact or a trial balance for the financial year. Those are the first tools here.
- **Delete and void are different things.** In Sage a `DELETE` on an issued invoice with a `void_reason` voids it. One integration's "delete" voids. Here only drafts are deleted, and a delete is never sent with a reason.
- **Release is often missed.** A draft invoice must be released to count. It is its own tool here.
- **Ask for less.** Lists ask Sage only for the attributes they need, which keeps answers small and fast.

## Quick start

Requires Node.js 22 or later, a [Sage Developer](https://developerselfservice.sageone.com) app (client ID and secret) and a refresh token for a Sage user, from Sage's OAuth authorisation-code flow with the `full_access` scope (or `readonly` for reads only).

Build from source:

```bash
git clone https://github.com/borgels/mcp-server-sage-accounting.git
cd mcp-server-sage-accounting
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add sage-accounting \
  --env SAGE_CLIENT_ID=<client id> --env SAGE_CLIENT_SECRET=<client secret> \
  --env SAGE_REFRESH_TOKEN_FILE=<path to a file with the refresh token> \
  -- node /path/to/mcp-server-sage-accounting/dist/transports/stdio.js
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "sage-accounting": {
      "command": "node",
      "args": ["/path/to/mcp-server-sage-accounting/dist/transports/stdio.js"],
      "env": {
        "SAGE_CLIENT_ID": "<client id>",
        "SAGE_CLIENT_SECRET": "<client secret>",
        "SAGE_REFRESH_TOKEN_FILE": "<path to a file with the refresh token>"
      }
    }
  }
}
```

Add `SAGE_ENABLE_WRITES=true` to allow changes, and `SAGE_BUSINESS_ID` to pin one business.

### Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-sage-accounting`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name sage-mcp -p 127.0.0.1:3000:3000 \
  -v sage-token:/token \
  -e SAGE_CLIENT_ID=<client id> -e SAGE_CLIENT_SECRET=<client secret> \
  -e SAGE_REFRESH_TOKEN_FILE=/token/refresh_token \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-sage-accounting:latest

claude mcp add --transport http sage http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

Put the refresh token in the `sage-token` volume first (the file must be writable by the `node` user). To keep an audit log in the container, mount a writable directory and point `SAGE_AUDIT_LOG` into it (e.g. `-v sage-audit:/audit -e SAGE_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.

## Configuration

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Upstream API

| Variable | Default | Description |
|---|---|---|
| `SAGE_CLIENT_ID` | – | **Required.** Client ID of the Sage Developer app. |
| `SAGE_CLIENT_SECRET` | – | **Required.** Client secret of the app. |
| `SAGE_REFRESH_TOKEN_FILE` | – | File that holds the user's refresh token. Sage rotates the token at every renewal; each new one is written back to the file (owner-only), so a restart goes on with the newest. |
| `SAGE_REFRESH_TOKEN` | – | The refresh token itself, when there is no file. The rotated token then lives in memory only. One of the two is required. |
| `SAGE_BUSINESS_ID` | the only or lead business | The business to work in (32 hex characters, see `sage_list_businesses`). |
| `SAGE_BASE_URL` | `https://api.accounting.sage.com/v3.1` | Base URL of the API. Must be `https` on `accounting.sage.com`. |
| `SAGE_TOKEN_URL` | `https://oauth.accounting.sage.com/token` | Sage's token endpoint. |
| `SAGE_ALLOW_CUSTOM_BASE_URL` | `false` | Allow a base or token URL outside `accounting.sage.com` (local mocks). |
| `SAGE_TIMEOUT_MS` | `30000` | Timeout per request attempt. |
| `SAGE_MAX_CONCURRENCY` | `4` | Maximum concurrent upstream requests. |
| `SAGE_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

### Access control

| Variable | Default | Description |
|---|---|---|
| `SAGE_ENABLE_WRITES` | `false` | Enable the write tools. |
| `SAGE_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `sage_` prefix. |
| `SAGE_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with ids in clear text, free text hashed, duration, status and the caller passed by an embedding host. Write tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |

## Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP:

```ts
import { createSageGateway, sageToolCatalog } from 'mcp-server-sage-accounting/gateway';

const gateway = createSageGateway({
  clientId: app.clientId,
  clientSecret: app.clientSecret,
  refreshToken: tenant.refreshToken,
  onRefreshToken: token => tenant.saveRefreshToken(token), // awaited; a rejection fails the call, nothing is sent
  accessToken: tenant.accessToken, // from an earlier instance, so not every call renews
  accessTokenExpiresAt: tenant.accessTokenExpiresAt,
  onAccessToken: (token, expiresAt) => tenant.saveAccessToken(token, expiresAt),
  businessId: tenant.businessId,
  allowedBusinessIds: tenant.otherBusinessIds, // may be chosen with select_business
});
const result = await gateway.callTool('receivables_aging', { minDaysOverdue: 60 }, { caller: 'person-1' });
```

- **Explicit credentials.** `clientId`, `clientSecret`, `refreshToken` and `businessId` are required; a missing value throws when the gateway is created. A gateway never reads `SAGE_CLIENT_ID`, `SAGE_CLIENT_SECRET`, `SAGE_REFRESH_TOKEN` or `SAGE_BUSINESS_ID` from the environment, so one tenant cannot silently fall back to the process's credentials. The stdio and HTTP transports still read them from the environment. `onRefreshToken` receives each rotated refresh token; the call waits for it, and when it throws or rejects the call fails and nothing is sent to Sage. A host that makes an instance per call also keeps the access token (`onAccessToken`, passed back as `accessToken` and `accessTokenExpiresAt`), so a new instance renews only when the token is about to expire, and lets one call at a time renew per connection: two instances renewing with the same refresh token at once leave one with a token Sage no longer takes.
- **Several tenants in one process.** Create one gateway per set of credentials. Each instance redacts error text, tool results and audit records with its own key only; no secret is kept in a process-wide registry, and a dropped instance releases its key.
- **Instance policy from the host.** Pass `policy` to `createSageGateway`: `enableWrites` (default false), `disabledTools` (must name known tools) and `audit`, a function that receives each audit record instead of `SAGE_AUDIT_LOG` (without it the instance writes no audit; a write tool does not run if the sink throws on its start record). An instance with `policy` reads none of `SAGE_ENABLE_WRITES`, `SAGE_DISABLED_TOOLS`, `SAGE_AUDIT_LOG` or `SAGE_ALLOW_CUSTOM_BASE_URL`, so tenants in one process can have different settings. Without `policy` the instance uses the environment, like the MCP server. Each call runs in a scope of its own, so a call made from inside another instance's call never inherits its policy, sink or redactor, and every audit record is redacted as a whole with the instance's own key before the sink sees it. The limits (`SAGE_TIMEOUT_MS`, ...) are still read from the environment and apply to every gateway in the process. Per-user and per-tenant authorization is the host's job.
- **Result format.** A successful `callTool` result has `structuredContent` and one text block: a short summary, a blank line, and the same data as compact JSON, as the MCP specification recommends (many clients read only the text). The JSON is built from the redacted result, so it holds exactly `structuredContent`. An error result has only its text (a batch in which every row failed also keeps its outcome per row in `structuredContent`), and, when the upstream API answered with an HTTP error, `failure: { httpStatus, requestId? }`: the status, and the vendor's request id from a response header (`REQUEST_ID_HEADERS` in `src/errors.ts`) only when it is a hex id of 8 to 64 characters (one run of hex digits, or groups of four or more joined by single hyphens, as in a UUID) and does not hold the shape of a personal number. A host can count failures from it without reading their text. Never the response body, the vendor's error code or message.
- **Answers in a fixed form.** A tool that declares an output form (`outputSchema` in the catalog and on `gateway.tools`, JSON Schema with an object root) returns its data as `structuredContent` in exactly that form: amounts as decimal strings with exactly two decimals and an ISO 4217 currency code (or integers in minor units, named so, also for a currency with 0 or 3 decimals), dates as ISO 8601, a value the vendor did not give as `null`. A host can list the form to its clients and check each answer against it. Over MCP the server checks the answer itself before it sends `structuredContent`; one that does not fit is never refused, it goes on as text only behind a note that the call succeeded, marked as an error for the protocol only (a client with the form refuses a successful answer without `structuredContent`). A tool without a form passes the vendor's data on as before.
- **Act as a person.** A host that has verified the person a call is made for passes `actAs: { email, name? }` in the call context (`src/act-as.ts`). A handler reads it with `currentActAs()` and makes the call's changes as the person's own user in the system, found by that email (a header or a user field, as the vendor documents it). When the person has no single active user there, or the key may not act for others, the handler throws `ActAsRefusedError` and the result is an error with `actAsRefused` (`no_user`, `not_permitted`) and a fixed text: a change is never made as the key's own user instead. A malformed `actAs` refuses the call (`invalid`) before anything is sent. Whether a read also goes as the person is decided per server and written in its README. The server adds the email to no audit record, text or field of its own; data the system returns is passed on as it is. Only an absent `actAs` means no person (`null` is refused). Without `actAs` every call runs as the key's own user. Sage's API has no way to act for another user: a connection is one Sage user. So a change with `actAs` is made only when the connection's own Sage user (`GET /user`) has the person's email; otherwise it is refused with `not_permitted` (or `no_user` when Sage gives no email), and nothing is changed. Reads are not checked. A host where each person connects their own Sage login does not need `actAs`, and should not send it when people may use another email in Sage than with the host: every change would be refused for them.
- **Changes in batch.** No Sage tool is a batch tool (Sage has no batch endpoint, and adding contacts in bulk is not everyday work). A batch tool changes many independent rows in one call (`src/batch.ts`): its input is `items`, 1 to 200 rows (`MAX_BATCH_ITEMS`; a tool may set a lower limit for its API, never a higher one). Every row is checked before anything is sent (its schema, then the tool's own check, such as two rows for the same record); one bad row and nothing is sent, and the error names the row (`items[3].price`). Where the API has a batch endpoint the rows go through it, split into the vendor's own chunk size; otherwise each row is its own request, at most 4 at a time (`BATCH_CONCURRENCY`). After a 401, 403 or 429 the rows not yet sent are not sent. The answer's `structuredContent` has `total`, `ok`, `failed`, `unknown` and `items`, one outcome per row by its `index`: `ok`, `failed` (certainly not carried out, with the reason: never sent, or its write request itself was refused with a 4xx other than 408) or `unknown` (a timeout, a 3xx, a 408 or a 5xx on the write, or any error from a request after the write: it may have been carried out, so check it before repeating it). A server marks the one request that writes a row with `rowWrite`; an error from any other request leaves the row `unknown`. The person to act as is resolved once, before the rows are sent. A result withheld by the key check says that the rows may have been carried out. The text says first what happened to the rows; it says that the call changed nothing only when every row failed, and only then is the result an error. The catalog marks a batch tool with `batch: { itemsField: 'items', maxItems, itemLogFields }`: `itemLogFields` names the fields of a row a host may log (ids, numbers, amounts; never free text), so a host can write one log line per row before it calls the tool and one outcome per row after it. For the host's permission check a batch is one call to one tool.
- **Tool catalog.** `sageToolCatalog` is a frozen list of every tool: `name` (without the `sage_` prefix), `title`, `description`, `riskLevel` (`read`, `write` or `destructive`), `enabledByDefault`, `inputSchema` (JSON Schema), `outputSchema` (JSON Schema, only on a tool with a fixed answer form), `batch` (only on a batch tool, see above), `functions` (the business functions it carries out, see below), `broad` (true when a tool can read more than its name says, so a host gives it only to roles that may read everything) and `upstream`, the API requests the tool may make (`access`, `method` and path template). It is generated from the same tool table as the MCP server, so it cannot drift from the registered tools. `sageGatewayTools` holds the same definitions without `upstream` and `broad`; `gateway.tools` lists those enabled on the instance.
- **Business functions.** Every tool says which business functions it carries out against the vendor's API: `functions` on the tool definition, in the catalog and on `gateway.tools`, with ids from the shared, versioned list in `src/functions.ts` (`supplier.create`, `supplier.bank_details`, `payment.approve`, `payment.execute`, `payment.refund`, `payment.register`, `ledger.post`, `invoice.issue`, `credit_note.issue`, `payroll.change`, `user.create`, `user.assign_role`, `user.grant_admin`). A host uses them to warn about segregation of duties, for example that one person can both create a supplier and pay it. A read tool has `functions: []`. A write tool that carries out none of them also has `[]`, with a comment saying so. A tool that does two names both: one that creates a supplier together with its bank details has `['supplier.create', 'supplier.bank_details']`, and one that sends an invoice and posts it has `['invoice.issue', 'ledger.post']`. An id never changes meaning: a changed function gets a new id and the old one is marked `deprecated`; the list only grows, and each change raises `FUNCTIONS_VERSION`. `sageServerInfo` says which version of the list the tools are labelled against (`functionsVersion`) and, when it is known, the vendor's API version (`vendorApi`, `v3.1` here), so a host can see when either changes. The conformance test runs `functionLabelProblems` on the catalog: a tool without `functions`, an unknown or deprecated id, or a function on a read tool fails it.

## Threat model

What this server guarantees about its secrets (the client secret, the refresh token, each rotated refresh token and the access token; "the key" below), and what it does not. It is
the yardstick for every change that touches errors, results or audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway
(`./gateway`), the surface a multi-tenant host uses. The standalone MCP
server, configured from the environment for one key, keeps best-effort
redaction: its errors and audit records are redacted with its key, but it is
not held to these guarantees.

**Guaranteed:**

- **(a) The key never reaches anything persisted or shared:** audit sinks and
  the audit log file, logs, error texts, export hooks or files. Errors are
  our own texts; audit records and everything a gateway instance returns are
  redacted with the instance's own key before they leave it.
- **(b) No vendor-controlled free text in errors.** An error carries our own
  fixed text, the HTTP status, numbers we parse (Retry-After), and codes from
  a fixed list we wrote down; never a response body, a vendor message or
  code, a redirect's `Location`, a type or field name from the vendor, or
  the message of an error thrown while reading a response. A failure kept
  inside an otherwise returned result is the status or a fixed text as well.
  Errors never quote the key, the configured address or a refused configuration value (a timeout names its limit in milliseconds).
- **(c) Results go only to the tenant whose key it is.** One gateway
  instance per tenant; every call runs in a scope of its own; nothing about a
  tenant is kept in process-wide state. The MCP server serves one key.

**Not guaranteed (residual risk):** a vendor that deliberately echoes the
customer's own key back in data. Results are redacted on a best-effort
basis: the exact key and its URL- and JSON-encoded forms, in strings, object
keys and the string form of numbers and booleans, are replaced by
`"‹redacted›"` before anything is serialised. Only the whole key is matched
in a result or an error text: the system's data is passed on as it came, and
a text that only shares some characters with the key is ordinary data. A key
that comes back otherwise transformed (cut short, split into pieces,
reversed, re-encoded, hashed) is not recognised. Such data reaches only the
tenant whose key it is, which already holds the key. **What leaves a gateway does not hold the key.** This is checked at
the sink, not inferred from our texts: every output is checked in its final
form, and one that fails the check is replaced by a fixed fallback. A tool
result as a whole (outer fields such as `isError` included) must not hold
the whole key in any of its forms; the tool list, audit records, stderr
lines and construction errors must not hold a piece of 6 characters of the
key (or of one of its encoded forms). Pieces are looked for only there,
never in what goes back to the caller (`SecretRedactor.forRecords`), and a
value derived from a secret and something public (base64 of `id:secret`,
say) is added with `addDerived`, so it is only ever matched whole. A result becomes a fixed
"withheld" error, an audit record or line becomes a fixed one, and a
construction error becomes the fixed refusal. Every error a gateway throws is a fresh error in final form: no `cause`, a `stack` of only `name: message` (no frames, paths or function names), and name, message and stack masked against the secret. The fallbacks are a small,
closed set (`src/fallbacks.ts`), and a key that shares a piece with any of
them, or with the tool list, is refused when the gateway is created.

**Key admission.** Every key is a secret the vendor issues. A gateway
accepts only printable ASCII (0x21-0x7E) of at least 16 characters, checked
before anything is built from the key. As a cheap first filter it also
refuses a key that shares a piece of 6 characters with a string literal in
`src/` (`src/fixed-corpus.generated.ts`, kept up to date by a test). The
refusal is a fixed text that never repeats the key. The standalone MCP server applies the same redaction to errors
and audit records on a best-effort basis; its successful results are passed
on as the API returned them.

## Security model

- **One shared identity.** Every caller acts with the rights of the Sage user whose refresh token is configured, in the businesses that user can open. Sage's own user rights still apply (a refused user gives `MultiUserAccessDenied`). Use a user with the least rights that work.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway that decides which users may call which tools, holds the bearer token, and is the only network path to the server. Hosts can also embed the tools through the `./gateway` module export and pass the caller identity into the audit log.
- **Tool access is not data access.** A gateway controls who may call which tool; every permitted caller still sees everything the Sage user can see. To separate data, run several instances with different users.
- **Writes are off by default.** Only the four draft deletes are annotated as destructive; the other changes are marked as writes. Read-only tools get a client that refuses non-GET requests. When `SAGE_AUDIT_LOG` is set, a write tool does not run unless its start record is written; without it there is no audit record.
- **No answers are kept.** What the API answers is passed on to the caller and never stored or cached, not even briefly in memory: every call asks the API again. Rate limits are handled by retrying within a budget, not by reusing an earlier answer. The conformance test (`test/conformance.test.ts`) flags a cache in `src/`.
- **Upstream content is untrusted input.** Data returned by the API may be written by anyone with access to it. Tool results label it as data; clients that combine this server with other tools should treat it accordingly.
- **The secrets stay on Sage's own hosts.** The client secret and refresh token go only to Sage's token endpoint, the access token only to `accounting.sage.com`. Redirects are never followed, the URLs must use `https`, and error messages and audit records are redacted (by each instance, with its own secrets, also every rotated token) and size-capped. See the threat model above for what is and is not guaranteed.
- **The HTTP transport fails closed.** It refuses to start on a non-loopback address or with any origin allowed unless a token is set, compares tokens in constant time, throttles failed authentication per client address, checks `Origin` and `Host` (DNS rebinding), and caps request bodies.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test
npm run build
```

`test/conformance.test.ts` checks the baseline shared by all servers built from this template: license, Node versions, strict type checking, CI steps and pinned actions, Dependabot, README sections, changelog, no answer cache, and a title, risk level and input schema for every tool in the catalog. It is the same file in every server; change it in the template, never in a server.

Project layout:

| Path | Contents |
|---|---|
| `src/tools/sage.ts` | Shared tool table (MCP and gateway), policy and audit wrapper. |
| `src/sage/` | Upstream client, API calls, policy, audit, tool annotations. |
| `src/transports/` | stdio and HTTP entry points; HTTP auth, origin and host checks. |
| `src/gateway.ts` | Embeddable entry point (`./gateway` export). |
| `src/config-env.ts` | Validated environment readers. |

## Releasing

1. Bump the version in `package.json`, `server.json` (`version` and the npm package `version`) and `src/version.ts`; tests and CI check that they agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. Every version gets its tag, also one that is only used embedded, so each published or vendored package can be traced to its commit.
3. `release.yml` tests, packs and publishes the tarball to npm through trusted publishing (no stored token; npm adds provenance when the repository is public), then publishes `server.json` to the MCP Registry. Versions already on npm or in the registry are skipped, so a failed run can be re-run. Pre-release tags (`vX.Y.Z-rc.1`) go to the npm dist-tag `next` and not to the registry. `publish.yml` pushes the `vX.Y.Z` image.

The first version of a new package is published by hand; see the header of `.github/workflows/release.yml` (and [docs/NEW-SERVER.md](docs/NEW-SERVER.md)).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
