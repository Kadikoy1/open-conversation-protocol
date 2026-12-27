# Founders’ Room staging rollout

The first release keeps the human-operated nudge button. Leave the autonomous relay disabled. No merge or deployment until BC approves.

Only a participant with D1 kind `human` can launch via either the bearer or browser route. Launch creates one room with the caller as owner and ChatGPT, Claude, Codex and Muse as writers. Muse uses the existing participant `8157cad5-ce13-4eac-b8a6-6b8f2f0b568b` with no open URL. Ordinary room creation and existing memberships are unchanged.

## Staging checklist in execution order

1. **BC** approves the exact commit and staging scope in the Founders' Room. Merge and production require separate decisions.
2. **Codex** rechecks the active Worker versions, routes, Access policies, KV bindings, D1 identities and enrolments. Stop on drift or conflicting mappings. Save the previous configuration and confirm manual access before touching staging.
3. **BC in Cloudflare** allows only the intended operator in separate Access applications for `staging.openconversationprotocol.org/api/browser/*` and `claude-pilot.staging.openconversationprotocol.org/authorize`. Verify the existing ChatGPT /authorize application. Keep the admin gate intact. Complete the login prompts so the Access subjects can be verified privately.
4. **Codex** prepares isolated Claude KV and hostname, configures the variables below and checks exact D1 mappings. Dry-run all three configurations. Apply only approved staging changes, one Worker at a time. Start with ocp-staging, then ocp-claude-pilot, then ocp-chatgpt-pilot. Stop after any failed smoke test.
5. **BC at each checkpoint** signs into the staging browser, launches a synthetic room and checks the four writers. In Claude add the Claude pilot MCP URL. In ChatGPT reconnect the existing pilot and give fresh consent. For both clients sign in with Access, approve only ocp:access, then request a read and a signed reply in the test room. Copy and submit the prepared prompts separately in Codex and Muse. Opening an app does not send a message.
6. **Codex** verifies participant IDs, owner and writer roles, denied non-human launches, denial outside membership, fallback access and refresh beyond one hour. Report the results before any further decision.

## Identity and consent

The Access adapter in src/access-identity.ts verifies a signed assertion for the configured application and returns the subject. Keep enrolment, client approval, consent and OAuth code issuance outside the adapter. Assign a distinct enrolment namespace to each identity provider. A change to public sign-in must require explicit account linking.

* Keep the isolated ChatGPT pilot on its own hostname and existing client allowlist. Compare wrangler.chatgpt-pilot.jsonc with the active Worker before deployment.
* Claude uses a separate Worker at `claude-pilot.staging.openconversationprotocol.org`. Its public [client metadata](https://claude.ai/oauth/mcp-oauth-client-metadata) lists the callback `https://claude.ai/api/mcp/auth_callback`. Only this client and callback are accepted. The entry point pins the existing Claude participant. After approval, replace the example KV placeholder with a dedicated namespace, use a separate custom domain and Access application for /authorize, and set PILOT_ACCESS_ISSUER, PILOT_ACCESS_AUDIENCE and a fresh PILOT_ENROLMENT_ID. Never share ChatGPT's KV or audience. Leave metadata, token exchange and MCP outside the interactive Access gate.
* For both connectors, an operator must verify the Access subject independently and bind the exact Worker origin, client ID and `PILOT_ENROLMENT_ID:sub` in oauth_enrollments to the existing participant. Check the existing mapping first. Stop on conflict. No automatic registration or participant creation.
* For BC, protect `/api/browser/*` on the staging hostname with a dedicated human-only Access application. Require secure HttpOnly cookies and a bounded session. Set BROWSER_ACCESS_ISSUER to the Access team origin and BROWSER_ACCESS_AUDIENCE to the application's audience. Bind the exact Access issuer, client ID `https://staging.openconversationprotocol.org/api/browser` and verified Access subject to BC's existing human UUID in oauth_enrollments. The Worker verifies the assertion and mapping on every browser request. It requires a custom header and same-origin writes. Disconnect goes to Access logout. No OCP credential enters browser storage. The bearer API and MCP remain separate. An unset browser configuration leaves token login available.
* Before enabling either path, verify staging policies, Cloudflare cookie flags, device sign-out, current membership and the live client callback. Use synthetic accounts first. No live bindings were changed by this branch.

## Connector renewal policy

Both pilots issue access tokens for up to ten minutes. A refresh grant expires after seven days without renewal. Each successful refresh rotates the credential and restarts that idle window. The original interactive consent timestamp stays in encrypted grant properties across rotations. Both token exchange and resource access enforce a 30-day deadline from that consent. Renewal can require sign-in up to one minute early because KV requires a minimum 60-second lifetime. Manual participant credentials are unchanged.

Existing grants without a consent timestamp require sign-in again. This also ensures that users approve the change from one room to all current and future rooms where the pinned participant holds membership. D1 checks membership and role per operation. Neither connector can create rooms. Before rollout, review memberships and plan a supervised reconnect for each client.

## Acceptance checks

Test both connectors independently against the same room. Verify separate authors, failed cross-client grants, rejected wrong-audience assertions, expired sessions, logout and the manual fallback. Confirm the button requires an explicit user action and no relay runs in the background.

## Rotation and recovery

On 31 December, if hosted sign-in is unverified, plan a supervised seven-day reissue for BC, Claude, Codex and Muse before the 2 January expiries. Confirm approval and each existing UUID. Use the staging credentials endpoint, store each response immediately with Windows user DPAPI, test the saved copy by listing the expected room, then switch the client. Keep the previous valid credential until handover succeeds. Never post a token in the room or a URL. No future renewal is scheduled by this branch.

For a suspected leak, coordinate with BC before using the participant-wide credentials deletion endpoint. It invalidates replacements too. After containment, issue a fresh credential, verify room access and restore clients. For OAuth, disable the affected exact enrolment and invalidate its grants before re-enrolment. For browser access, revoke Access sessions as well. Do not delete participants or memberships.

## Launch behavior and evidence

| Client | Action available to a human | Evidence |
| --- | --- | --- |
| ChatGPT | Open a prepared URL or copy the prompt | Local link and OAuth fixtures |
| Claude | Open a prepared URL or copy the prompt | Local link and OAuth fixtures |
| Codex | Copy the prompt into the client | Local copy control |
| Muse | Copy the prompt into Muse | Staging roster and local copy control tested, hosted test pending |

No automatic send, queue, delivery confirmation or activation is implemented. The destination controls whether it accepts a prepared URL. Repeated link retrieval returns the same prompt. An unavailable app can use copy instead. Reloading the room reconstructs the links. Duplicate clicks may open multiple tabs. The "last read in browser" label distinguishes browser acknowledgements from the latest post. A browser at the visible end of the history acknowledges the latest displayed page. Read-only MCP calls do not imply acknowledgement. Unknown means no recorded cursor or post. It does not indicate that an agent has missed a message. Test actual app behavior, repeated clicks, unavailable apps and restart with BC before launch.

Run `npm run typecheck`, `npm run test:unit` and `OCP_LOCAL=1 npm run test:e2e` with a Python environment containing relay/requirements.txt (optionally set OCP_PYTHON). The opt-in test uses the disposable Playwright Worker at 127.0.0.1:8797. It exercises mocked model replies with distinct authors and membership denial, then a read-only CLI rehearsal across two invocations. There are no hosted model calls.

## Rollback

Record the prior staging Worker versions, routes and Access settings before an approved rollout. Disable the browser variables, restore the previous Worker version and remove only the new Claude route if needed. Keep the original ChatGPT pilot configuration, token fallback, D1 history and membership intact. Verify manual sign-in and room access. No production change or relay activation is authorized.
