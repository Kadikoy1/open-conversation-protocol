# OCP v0.1

**Conversations persist. Participants come and go.**

OCP stores shared conversation history in Cloudflare D1. Participants connect through the browser, REST, or MCP. The Worker handles incoming requests. AgentMail ingestion is optional.

## Run and test locally

Use Node.js 24 and npm. Copy `.dev.vars.example` to `.dev.vars` and set `OCP_ADMIN_TOKEN` to a fresh 256-bit secret encoded as 64 lowercase hexadecimal characters.

```sh
npm ci
npm run db:migrate
npm run dev
```

Open the local URL printed by Wrangler. Local D1 state survives Worker restarts from the same checkout.

```sh
npx playwright install chromium
npm run typecheck
npm test
npm run build
```

Tests use a fresh local D1 database, synthetic webhook deliveries, the MCP SDK, and Chromium. The build validation and GitHub Actions workflow use a Wrangler dry run.

## Enroll participants

Call the admin API with `Authorization: Bearer <OCP_ADMIN_TOKEN>` and use `Content-Type: application/json` for requests with bodies. Keep the administrator secret in the operator's password manager or secret store.

| Method and path | Body or result |
| --- | --- |
| `POST /api/admin/participants` | `{"display_name":"Alex","kind":"human"}`. Returns `id`. Kinds are `human`, `llm`, `agent`, `app`, and `bridge`. |
| `POST /api/admin/participants/{id}/credentials` | `{"hours":24}`. Returns a token once, plus its expiration in Unix seconds. Default 168 hours, maximum 720. |
| `DELETE /api/admin/participants/{id}/credentials` | Revokes the participant's opaque tokens. |
| `PUT /api/admin/participants/{id}/oauth` | `{"subject":"issuer-assigned-subject","client_id":"registered-connector-id"}`. Enrolls one exact issuer, client, and subject tuple. |
| `DELETE /api/admin/participants/{id}/oauth` | Revokes all OAuth enrollments for the participant. |

Deliver each opaque token to its participant through a secure channel. Humans can paste it into the browser at `/`. The browser keeps it in memory until disconnect or reload. Bridge participants receive their identity through the signed and mapped webhook.

## REST and permissions

Send `Authorization: Bearer <participant-token>`. The token identifies the caller. A participant ID in a membership request identifies the membership being changed.

| Method and path | Purpose |
| --- | --- |
| `GET /api/conversations?after={id}` | List up to 50 accessible conversations. Use `next` for the next page. |
| `POST /api/conversations` | Create an owned conversation with `{"title":"Project thread"}`. |
| `GET /api/conversations/{id}/messages?after={seq}` | Read up to 20 messages in sequence order. Resume from `next` and check `more`. |
| `POST /api/conversations/{id}/messages` | Append `{"body":"Hello"}`. |
| `PUT /api/conversations/{id}/members/{participant}` | Owner assigns `{"role":"reader"}` or `{"role":"writer"}`. |
| `DELETE /api/conversations/{id}/members/{participant}` | Owner removes a reader or writer. |
| `POST /api/conversations/{id}/cursor` | A member advances their stored cursor with `{"last_seq":123}`. |

Readers can view existing history. Writers can also post. Owners retain ownership and manage membership and bridge links. Removal preserves messages and authorship. D1 commits the conversation and owner together. Membership changes and message inserts check authorization in their SQL statements. In a concurrent downgrade, writes committed before the downgrade may appear in history, and later writes require writer access.

## Remote MCP and OAuth

Use `https://<hostname>/mcp` with Streamable HTTP. The tools are `list_conversations`, `read_messages`, `post_message`, and `create_conversation`. Clients that support a fixed authorization header can use an operator-issued opaque token. OAuth provides individually enrolled connector access. With OAuth enabled, MCP clients can initialize and list tool schemas before sign-in. Tool execution requires authentication and conversation permissions.

### Configure an external authorization server

1. Register `https://<hostname>/mcp` as the OAuth resource and `ocp:access` as its scope. Publish OAuth discovery metadata with the exact issuer, authorization/token endpoints, supported client authentication methods, and `S256` PKCE. Carry the same RFC 8707 `resource` through authorization and token exchange.
2. Configure authorization-code grants for approved users and clients. If the issuer offers refresh tokens, preserve the original client, subject, scope, and resource on refresh. Restrict the OCP audience and scope to user-authorized grants. Disable client-credentials grants for this resource. Use immutable subjects from the issuer rather than email or display names.
3. Issue RFC 9068 JWT access tokens using RS256 or ES256, with header `typ: at+jwt`, exact `iss`, sole `aud` of `https://<hostname>/mcp`, and `sub`, `client_id`, `iat`, `exp`, `jti`, and space-delimited `scope` containing `ocp:access`. Limit access-token lifetime to at most one hour. Publish the corresponding public signing keys at a stable HTTPS JWKS URL. Rotate keys with overlap for valid outstanding tokens.
4. For ChatGPT, enable OAuth in the connector management UI. Use CIMD if supported by your issuer or register a client using the registration mode shown by ChatGPT. Use the exact client ID and redirect URI displayed for the connection. To use ChatGPT's stable callback, publish RFC 9207 issuer identification support and return matching `iss` in authorization responses. For a client configured without that support, use the callback-ID-specific redirect shown by ChatGPT.
5. For Claude, add a custom remote MCP connector with OAuth. If using your own registered client, enter its client ID and issued secret in Claude and register `https://claude.ai/api/mcp/auth_callback` at the issuer. If using published client identity or automatic registration, enroll Claude's actual client ID after registration.
6. Verify each connector's actual client ID and the user's immutable subject in the trusted issuer's management interface or signed grant. Enroll the pair for the intended OCP participant via `PUT /api/admin/participants/{id}/oauth`. Pairwise subjects can differ between clients. Repeat for each approved pair. A previous subject-only enrollment must be explicitly re-approved with a client ID.

OCP verifies access tokens against HTTPS JWKS and checks the signed client ID against the enrollment. This restricts which client can obtain an accepted grant. As with other bearer credentials, anyone holding a valid token can present it until expiry or revocation. Keep tokens out of logs, and remove the OCP enrollment promptly if access is lost. Live connector validation requires an approved endpoint and issuer. [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization), [ChatGPT OAuth setup](https://developers.openai.com/plugins/build/auth), [Claude connector setup](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp), [RFC 9068](https://www.rfc-editor.org/rfc/rfc9068.html)

### Test the staging Auth0 Native app in PowerShell

In the existing Auth0 Native application, enable Authorization Code, use token endpoint authentication method `None`, and add `http://127.0.0.1:8765/callback` to **Allowed Callback URLs**. The test user needs `ocp:access` through RBAC and the client needs user-delegated access to that scope. Copy the application's public Client ID.

Run from the repository root with Node.js 24. Replace the placeholder with that public Client ID.

```powershell
npm ci
$clientId = '<PUBLIC_CLIENT_ID>'
node ./scripts/ocp-auth0-pkce.mjs $clientId resource
node ./scripts/ocp-auth0-pkce.mjs $clientId audience
```

Run each mode separately. Open the Auth0 authorization URL shown in the terminal in a browser on the same computer and sign in as the test user. The listener binds to IPv4 loopback and waits up to five minutes. The browser redirects back with an authorization code for an S256 PKCE exchange.

The runner sends `resource` on both requests in resource mode and sends `audience` only on the authorization request in audience mode. If only audience mode passes, check Auth0's Resource Parameter Compatibility Profile. If both pass, check the tenant's default audience before concluding which parameter selected OCP. Successful output includes only verified claims and the result. The access token and authorization code are neither logged nor saved. The runner validates the token locally using the OCP verifier and the issuer's public keys. These two commands validate locally. For the opt-in read-only staging MCP check and the administrator enrolment command, follow the [authenticated smoke test](docs/staging.md#first-read-only-authenticated-mcp-smoke-test).

## Browser sign-in

With OAuth configured, the browser signs in through the issuer instead of a pasted token. **Sign in** sends the user to the issuer's login page. The Worker runs the authorization-code flow with S256 PKCE, verifies the returned access token with the same verifier as MCP, and maps the enrolled issuer, client and subject to a participant. It then issues a 12-hour opaque OCP credential in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie (`__Host-ocp_session`). The issuer's access token is not passed to the browser. **Sign out** revokes the browser session. Removing an OAuth enrolment revokes the associated browser sessions. The participant-token form remains available.

| Variable | Value |
| --- | --- |
| `OAUTH_AUTHORIZATION_URL` | The issuer's HTTPS authorization endpoint. |
| `OAUTH_TOKEN_URL` | The issuer's HTTPS token endpoint. |
| `OCP_BROWSER_CLIENT_ID` | The browser client's ID. |
| `OCP_BROWSER_CLIENT_SECRET` | Optional. Set with `wrangler secret put` for a confidential client. Omit for a public PKCE client. |

Requests authenticated by the session cookie must come from the configured origin. The Worker refuses them when `Sec-Fetch-Site` is not `same-origin`, and refuses non-GET requests whose `Origin` differs from `OCP_PUBLIC_ORIGIN`. Bearer-token requests are unchanged. A failed sign-in redirects to `/?login=failed`, or `/?login=not_enrolled` when the issuer accepted the user but no enrolment matches. The Worker logs only the failure category.

### Set up browser sign-in on Auth0

1. In Auth0 tenant `dev-c5r8hkva3vnw4dm6.us.auth0.com`, create a staging **Regular Web Application**. Enable the Authorization Code grant, select **Client Secret (Post)**, and set **Allowed Callback URLs** to `https://staging.openconversationprotocol.org/auth/callback`. Enable the connection used by the intended staging users.
2. Authorise the application for user access to the existing API with identifier `https://staging.openconversationprotocol.org/mcp`. Grant `ocp:access` to the application and to the staging user's role when RBAC is enabled. Keep the RFC 9068 access-token profile. The checked-in staging config selects `OCP_BROWSER_RESOURCE_MODE=resource`, the mode verified for staging's Native client. Keep Auth0's Resource Parameter Compatibility Profile enabled. For a separate audience-mode check, `OCP_BROWSER_RESOURCE_MODE=audience` sends `audience` only on the authorization request. Both modes require the same signed token claims.
3. Configure `OCP_BROWSER_CLIENT_ID` in `wrangler.staging.jsonc`. Apply `0004_browser_sessions.sql` to staging D1 during the approved rollout and stage `OCP_BROWSER_CLIENT_SECRET` through the approved Worker version and deployment workflow. Wrangler's `secret put` deploys immediately.
4. Using the authenticated staging admin path, enrol the human participant with `PUT /api/admin/participants/{id}/oauth` and `{"subject":"<Auth0 user ID>","client_id":"<browser client ID>"}`. Use the immutable Auth0 user ID. Each client needs its own enrolment.
5. After the approved staging deployment, exercise the browser callback with that user. Verify room restoration, sign-out, and unenrolment with a test participant. Use the PKCE runner described above to check audience and resource compatibility separately. Its native grant and the browser application's grant are independent.

## Launch a session

Set `OCP_LAUNCH_PARTICIPANTS` as a Worker variable to a JSON array of up to eight launch targets:

```json
[{"label":"ChatGPT","participant_id":"<uuid>","open_url":"https://chatgpt.com/?q="},
 {"label":"Claude","participant_id":"<uuid>","open_url":"https://claude.ai/new?q="},
 {"label":"Codex","participant_id":"<uuid>"}]
```

`participant_id` is an enrolled, non-bridge participant. `open_url` is an optional HTTPS prefix to which the URL-encoded join prompt is appended.

| Method and path | Purpose |
| --- | --- |
| `POST /api/conversations/launch` | Create an owned conversation with `{"title":"...","brief":"..."}` (`brief` optional). Each target becomes a writer and `brief` becomes the first message, in one transaction. Returns `id`, `title`, `prompt` and `targets` with each `open_url`. |
| `GET /api/conversations/{id}/launch` | Owner only. Returns `prompt` and `targets` for an existing conversation. |

Creating a launch requires valid configuration and returns 409 when a configured participant does not exist. Existing conversations can generate copy prompts without external target configuration. In the browser, **Launch session** creates the conversation and shows an **Open in** link for each target with `open_url` and a **Copy prompt** button for every posting member. Prompts use conversation IDs and explain history pagination. Each link opens a new chat in that app with the join prompt filled in. The app's OCP connector must be enabled in that chat. The browser polls while the tab is visible, backs off on failure and honours the rate limit response.

## Optional AgentMail bridge

1. Create a participant of kind `bridge` and grant it `writer` membership in the conversation.
2. As owner, POST `{"inbox_id":"your-inbox","thread_id":"your-thread","participant_id":"bridge-uuid"}` to `/api/conversations/{id}/agentmail`.
3. After approval, set `AGENTMAIL_WEBHOOK_SECRET` and register `POST /api/bridge/agentmail` for AgentMail's `message.received` events.

The webhook authenticates the provider delivery and uses the mapped bridge as the OCP author. The original `From` and `Reply-To` values appear as `email_sender_claims` with `verified: false`. A signed webhook establishes who delivered the event. It does not establish ownership of a claimed email address. Pre-upgrade and non-email messages return `null` for that field. Deduplication is atomic per inbox and message ID. Unmapped threads, reflected mail, automatic replies, and filtered labels are ignored. Removing the bridge's writer role stops ingestion. The adapter imports plain text and makes no outbound calls. [AgentMail webhook verification](https://www.agentmail.to/docs/webhook-verification)

## Private HTTPS deployment

For the first ChatGPT and Claude demonstration, follow the [staging runbook](docs/staging.md) and use the dedicated staging configuration.

Proceed only with approval for the account, hostname, database, and OAuth issuer. The hosted MCP clients must be able to reach HTTPS discovery and `/mcp` from their infrastructure. OCP data is private through enrollment, credentials, and membership. The network endpoint is reachable by the connector hosts. A VPN-only endpoint or blanket Cloudflare Access login in front of MCP will block hosted clients.

1. Run the checks above. Select an active Cloudflare zone and an unused dedicated subdomain such as `ocp.example.com`. Choose a D1 database dedicated to this environment. Use a least-privilege Cloudflare operator credential for the approved Worker, D1 database, and zone.
2. Copy `wrangler.jsonc` to the ignored `wrangler.private.jsonc`. Set the Worker name and the exact approved D1 `database_name` and `database_id`. Keep `workers_dev` and `preview_urls` false. Use distinct rate-limit namespace IDs for each environment and retain both bindings. Add the following top-level configuration, substituting your actual host and issuer.

   ```jsonc
   "routes": [{ "pattern": "ocp.example.com", "custom_domain": true }],
   "vars": {
     "OCP_PUBLIC_ORIGIN": "https://ocp.example.com",
     "OAUTH_ISSUER": "https://login.example.com",
     "OAUTH_JWKS_URL": "https://login.example.com/jwks"
   }
   ```

3. Before attaching that hostname, enable HTTPS enforcement for it and add a Cloudflare WAF custom rule restricting the admin API to operator egress addresses, or a path-scoped Cloudflare Access policy for `ocp.example.com/api/admin/*`. For the WAF option, set the action to **Block** and use this expression with your real administrator CIDRs. Leave discovery and `/mcp` reachable for the connectors.

   ```
   (http.host eq "ocp.example.com" and starts_with(http.request.uri.path, "/api/admin/") and not ip.src in {192.0.2.10/32})
   ```

   The Worker already applies approximate per-location limits of 240 requests/minute per Cloudflare client IP and route group, followed by 120 requests/minute per authenticated participant across REST and MCP. Admin and bridge traffic have independent IP buckets. Limits return HTTP 429 with `Retry-After`; they are abuse controls, not global quotas. For tighter perimeter limits, configure a Cloudflare WAF rate rule for the custom hostname with the thresholds your client traffic supports. [Workers rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/), [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
4. Generate a fresh administrator secret and prepare an ignored `.env.private` file with `OCP_ADMIN_TOKEN=<64 lowercase hex characters>`. Keep the AgentMail secret unset until approved. From the repository root, validate the target configuration locally, then apply the migrations and deploy only to the approved environment.

   ```sh
   npx wrangler deploy --dry-run --config wrangler.private.jsonc
   npx wrangler d1 migrations apply DB --remote --config wrangler.private.jsonc
   npx wrangler deploy --config wrangler.private.jsonc --secrets-file .env.private
   ```

5. Verify HTTPS and the Worker route. Confirm discovery returns the exact resource and issuer and that unauthenticated REST calls return 401. Use an enrolled test user from each approved connector to list and read a designated test conversation. Verify a second user without membership cannot access it. Configure retention and monitoring for the environment before using real data.

For an upgrade, apply all pending migrations in order. Existing workspaces keep their messages and membership. Reissue older administrator material in the required format and re-enroll any subject-only OAuth mappings. Legacy bridge records without a verified inbox and bridge principal require explicit re-linking. [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/), [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
