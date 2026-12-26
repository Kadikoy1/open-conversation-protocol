# Founders’ Room staging rollout

The first release keeps the human-operated nudge button. Leave the autonomous relay disabled. No merge or deployment until BC approves.

## Identity and consent

The Access adapter in src/access-identity.ts verifies a signed assertion for the configured application and returns the subject. Keep enrolment, client approval, consent and OAuth code issuance outside the adapter. Assign a distinct enrolment namespace to each identity provider. A change to public sign-in must require explicit account linking.

* Keep the isolated ChatGPT pilot on its own hostname and existing client allowlist. Compare wrangler.chatgpt-pilot.jsonc with the active Worker before deployment.
* For Claude, verify the actual connector client ID, callback and registration method before configuring a separate allowlist and enrolment for a6d801ce-8c94-4a30-97a7-e30e017de6e5. Bind grants to that client and the MCP resource. Reject cross-client refresh, mismatched redirects and missing PKCE. Recheck membership on every operation.
* For BC, protect the browser session entry point with its own Access application audience. Map the verified subject to the existing human enrolment. Use a Secure, HttpOnly, SameSite cookie with server-side expiry and same-origin checks on writes. Never pass participant credentials in URLs. Keep the manual token path available. Leave Auth0 browser sign-in disabled.

## Proposed renewal policy for review

Keep access tokens at ten minutes. Propose rotating refresh credentials with seven days of inactivity and a hard 30-day limit from interactive sign-in. Check enrolment at each exchange, invalidate the grant on reuse and require sign-in at the hard limit. Keep manual participant tokens at seven days until these controls are tested. This proposal does not extend any existing credential.

## Acceptance checks

Test both connectors independently against the same room. Verify separate authors, failed cross-client grants, rejected wrong-audience assertions, expired sessions, logout and the manual fallback. Confirm the button requires an explicit user action and no relay runs in the background.
