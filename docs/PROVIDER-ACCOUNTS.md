# Provider accounts and fallback

Settings > Providers accepts multiple credentials for each provider. **Add key** adds one
key without replacing saved keys or logins. Repeating a supported sign-in adds a separate
account; when the provider returns an account identifier, signing into the same account
again updates that account. The command palette uses the same additive behavior.

Claude has two explicit choices:

- **Add Claude account (browser)** opens the system browser and receives the result through
  a one-shot localhost callback. Return to Stormcoder after approving access.
- **Use authorization code** opens the provider's confirmation page and asks you to paste
  its code. Use this when the browser cannot reach the local callback.

Both choices use PKCE and independent random state. The browser callback listens only on
loopback, checks the callback path and state, and closes on success, error, cancellation,
or timeout. The code input is masked. A configured custom `anthropic.authUrl` continues to
use its own web sign-in flow.

Antigravity signs in with Google. Stormcoder asks Google to show its account chooser each time, so
a second Google account is added by picking it there. Each account is stored with its address, and
signing into an account that is already saved updates it. The sign-in needs Antigravity's OAuth
client secret. Official releases carry it: the release workflow passes the repository secret
`ANTIGRAVITY_CLIENT_SECRET` to the build, which compiles it into the app, so nothing needs setting up.
It is not protection (a value inside an app can be read out of it) and it is never committed. A value
in the environment, or in a `.env` file in Stormcoder's user data folder, takes precedence over the
built-in one. A build made without the secret says so when you try to sign in.

GitHub Copilot, Grok and Kiro sign-ins are stored as named accounts too (`@login` for GitHub, the
address in the token for Grok and Kiro when it has one). Copilot and Grok use a device-code page, which
signs in whichever account the browser has open on that site: switch accounts there first to add a
second. Kiro imports the account Kiro's own IDE or CLI is signed into, so sign in there as the other
account and import again.

ChatGPT uses its existing browser callback. OpenRouter, Copilot, Grok, Kiro and custom web
sign-in providers retain their existing authorization or import mechanisms; repeating them
retains earlier credentials. Providers without an account sign-in flow accept multiple API
keys. Local CLI providers continue to use the CLI's own session. Cloudflare tokens still
use the configured Cloudflare account ID; tokens for a different Cloudflare account need
that matching account ID. A provider-wide base URL applies to the whole credential pool.

To use a different browser account, select it on the provider's login page. If the browser
automatically reuses a login, sign out on that page before adding the other account.
Stormcoder does not copy browser cookies or the desktop application's private credentials.

## Selection and recovery

The newly added credential becomes active. On restart, an environment credential takes
initial precedence, then saved API keys, then saved sign-ins. An environment credential
can fall back to saved accounts, and cannot be removed from Settings. Clearing saved
credentials leaves the environment variable alone.

Authentication failures, payment refusals, rate limits and recognized quota errors park the failed
account and select another available credential for the same provider. Each request tries distinct
credentials with a bounded retry budget. A normal OAuth access-token expiry is refreshed before the
account is treated as exhausted, and a token the server refuses before its stated expiry is refreshed
once too. Refreshes are single-flight per account, so parallel chats cannot spend the same rotating
refresh token twice. A sign-in whose refresh the issuer rejects is kept and marked "sign in again"; it
does not affect the other accounts, and signing in to it again replaces it. A refresh that fails for
another reason, such as no network, parks nothing.

Pooled credentials surface HTTP 429 immediately rather than waiting through the single-key
transport's backoff. Exchanged wire tokens inherit that behavior. Token-window pacing is
also separate for each credential, so an exhausted account cannot delay its replacement.

A wait the provider states is used as it is, up to one day. Without one, a cooldown lasts one minute,
or fifteen for recognized allowance or billing exhaustion. A limit or a refusal that concerns one model
parks the account for that model only; a refused key, an unpaid account and a used-up subscription
window park it for every model. Cooldowns are kept in memory and expire automatically; a successful
request on another account does not clear them.

A cooldown only decides the order. When every credential is parked, the one that frees up first is still
sent, so one key is never locked out by the app itself. When all accounts are briefly rate limited the
request waits once, for up to 30 seconds. A limit further away than two minutes is not waited for: the
run stops, keeps what it did, and names the time the limit resets.
No fallback replays a visible response that has already started, or repeats executed tools.
Provider model permissions are still enforced: changing accounts cannot grant access to a
model that the account does not support.

Each provider's accounts are listed in a collapsible section on its card, showing which account is in use and which are cooling down.
The account list supports individual removal. Use **Refresh status** to update the displayed
active account and cooldown deadlines after a run. **Additional API keys > Replace backup keys**
replaces the existing backup-key list; use **Add key** to append one key. **Remove all saved
accounts** clears saved keys and sign-ins for that provider.

## Which provider and model are used

When an account is added and the default provider has no credential and was never chosen by the user, the
provider just connected becomes the default.

Until a model is picked, a provider's model follows its live list: the newest version of its everyday
line (`LINES` in `src/providers/defaultModel.ts`), never a preview or a dated snapshot, and never a paid
model on a gateway while a free one fits. The names in the settings are only used before a list has
loaded. Lists are fetched again after twelve hours. A model the user picked is never changed for them;
when the provider stops listing it, the picker says so and offers the closest replacement in one click.
What a model can do (context length, reply length, images, tools, reasoning effort) comes from the list
where the provider states it, and otherwise from rules that go by model generation, so a newly released
model works without an app update.

The reasoning effort (`/effort`, or the picker beside the model) belongs to a chat. Auto sends nothing,
which leaves each model at its own default. A level the model does not have becomes the nearest one it
has, and a server that refuses the setting is asked again without it.

A ChatGPT sign-in always uses the ChatGPT plan. It is never exchanged for an API key, which would bill
API credit instead.

## Storage and compatibility

The existing `stormcoder.apiKey.<provider>`, `stormcoder.apiKeysExtra.<provider>`, and
`stormcoder.oauth.<provider>` secrets remain readable. Additional OAuth sessions are stored
in `stormcoder.oauth.accounts.<provider>` in the same encrypted SecretStorage. Each session
has a stable slot and refresh token. Account changes are serialized; a late refresh cannot
restore a removed account or overwrite a newer authorization.

Settings receives only opaque account IDs, display names, credential kinds and cooldown
state. Keys, access tokens and refresh tokens are never sent to the webview. Credential
administration stays desktop-only and is denied to paired remote clients. A paired phone is also not sent the account list (names such as e-mail addresses and GitHub logins) or a self-hosted server's full address, only whether a provider has credentials and the server's host.

## Verification

`scripts/test-multi-account.mjs` covers mixed API/OAuth pools, legacy sessions, concurrent
additions and refreshes, exhausted pools, cooldown recovery, environment fallback, account
removal, exchanged-token retry behavior, and both Claude authorization flows against local
callbacks and mocked token endpoints. `scripts/test-agent-loop.mjs` covers reaching the
fifth account, stopping after exhaustion, and avoiding partial-response replay.
`test/multi-account-e2e.mjs` runs the real settings UI and engine against a local provider,
including Ask/Agent fallback and individual account removal. The normal `npm test` includes
these tests alongside the existing regression suites.

These automated authorization tests do not use live Claude or ChatGPT accounts. Provider
consent screens, account entitlement, and production token issuance require verification
with the account owner before release.
