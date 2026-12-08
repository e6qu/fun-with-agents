# Secret injection at the egress proxy: threats and techniques (2025-2026)

Method note: research was done on 2026-12-08. WebFetch could not reach pages in this session (microsandbox.dev and genai.owasp.org failed DNS resolution because they are outside the session's allowed network domains), so every finding below rests on search-engine extracts of the cited pages, not full reads. Where a claim rests on a secondary source or on a GitHub issue/PR rather than a product's documentation, this is said. Many of the sharpest findings come from open-source issues and PRs from 2026: they are evidence of failure modes that practitioners found, not vendor specs.

## 1. Placeholder substitution: where it may happen, and what goes wrong

### Takeaway
The pattern is now common (Deno Sandbox, Fly.io Tokenizer, Modal, Daytona, microsandbox, many OSS proxies): the workload holds an inert placeholder, and the proxy swaps in the real value only on requests to hosts the secret is bound to. The two failures that recur are (a) substitution not bound per secret to that secret's hosts, so a placeholder carried to another allowed host becomes the real secret there, and (b) substitution in bodies, URLs or arbitrary headers, which lets an allowed host that reflects or stores request content hand the real value back. Mitigations: per-secret host binding, header-only (or named-header-only) substitution by default, and refusing requests with extra copies of the placeholder.

### Cited Findings
**Products and their rules**
- Deno Sandbox (launched Feb 2026): secrets never enter the sandbox's environment; Deno Deploy substitutes them only when the sandbox makes outbound requests to an approved host; code inside sees only a placeholder — [Deno docs: Sandbox security](https://docs.deno.com/sandbox/security/); [Deno blog](https://deno.com/blog/introducing-deno-sandbox); [Simon Willison on Deno Sandbox](https://simonwillison.net/2026/Feb/3/introducing-deno-sandbox/)
- Deno caveat: the host allowlist (`allowNet`) is opt-in; when omitted, all outbound requests are allowed; the docs recommend pairing secrets with `allowNet` so that a tricked process cannot send credentials to an unexpected endpoint — [Deno docs: Sandbox security](https://docs.deno.com/sandbox/security/)
- Whether Deno substitutes in bodies/URLs as well as headers was disputed in the HN launch thread (one commenter: headers only; a reply: URL params and body too); a commenter noted the scheme's security depends on tight control "not only [of] what hosts you'll send requests to, but what parts of the requests themselves" — [HN thread](https://news.ycombinator.com/item?id=46874097). Not settled by the docs found.
- Daytona: its proxy substitutes placeholders in request headers only; body substitution is not supported — [Daytona docs: Secrets](https://www.daytona.io/docs/en/secrets/)
- microsandbox: injection scopes are configurable; header substitution on by default, body substitution off by default; HTTP/2 DATA-frame substitution is not supported, so matching body placeholders are blocked rather than leaked — [microsandbox TS secrets](https://docs.microsandbox.dev/sdk/typescript/secrets); [microsandbox Rust secrets](https://docs.microsandbox.dev/sdk/rust/secrets). microsandbox recommends limiting substitution to the credential header so a reflecting endpoint cannot return the secret in an unrelated header — [microsandbox: Secret handling](https://docs.microsandbox.dev/security/secrets)
- Modal injects headers outside the sandbox so the secret never appears in the sandbox environment — [Modal: Sandbox secret injection](https://modal.com/docs/guide/sandbox-secret-injection)
- E2B notes network rules alone do not grant or restrict secret access; separate allow/deny settings are needed — [E2B: Inject secrets](https://docs.e2b.dev/secrets/inject)
- Cloudflare Sandbox SDK has an outbound-traffic guide and an April 2026 changelog for outbound Workers with TLS auth (details not retrieved) — [Cloudflare outbound traffic](https://developers.cloudflare.com/sandbox/guides/outbound-traffic/index.md); [Cloudflare changelog 2026-04-13](https://developers.cloudflare.com/changelog/post/2026-04-13-sandbox-outbound-workers-tls-auth/index.md)
- Fly.io Tokenizer (open source, Go): clients seal secrets to the proxy's Curve25519 public key and send the sealed value in a `Proxy-Tokenizer` header; each secret carries `allowed_hosts` or `allowed_host_pattern`; unsealed proxying (`OPEN_PROXY`) is off by default; the proxy can also use the decrypted secret to HMAC parts of requests — [superfly/tokenizer](https://github.com/superfly/tokenizer); [Fly.io blog: Tokenized Tokens](https://fly.io/blog/tokenized-tokens/). Companion SSOkenizer runs the OAuth flow and returns a sealed token — [superfly/ssokenizer](https://github.com/superfly/ssokenizer)
- Anthropic (Claude Code on the web, late 2025): git credentials and signing keys never enter the sandbox; the git client uses a custom scoped credential to a proxy, which verifies the credential and the content of the git interaction (e.g. pushing only to the configured branch) before attaching the real GitHub token — [Anthropic engineering: Claude Code sandboxing](https://www.anthropic.com/engineering/claude-code-sandboxing); [InfoQ](https://www.infoq.com/news/2025/11/anthropic-claude-code-sandbox). Anthropic's Agent SDK secure-deployment guide covers the same proxy approach — [Secure deployment](https://code.claude.com/docs/en/agent-sdk/secure-deployment)
- NVIDIA OpenShell: sandbox clients use placeholder AWS credentials; the proxy strips the placeholder `Authorization` header and re-signs with real credentials — [OpenShell AWS SigV4](https://docs.nvidia.com/openshell/latest/providers/aws-sigv4)

**Documented failure modes (OSS issues/PRs, 2026)**
- Cross-host carry: a proxy swapped the placeholder on every request regardless of destination, so "a host-A placeholder carried to allowed host B (pasted into a prompt, echoed by a tool) reached B as host A's real secret"; fix scopes each secret to its own hosts — [ethosagent/warden PR #384](https://github.com/ethosagent/warden/pull/384)
- Body substitution + reflection: "For a malicious or prompt-injected guest that can reach an allowed host which reflects request content, the real secret is recoverable inside the VM"; proposed fix is header-only substitution or a scope option — [boxlite issue #1500](https://github.com/boxlite-ai/boxlite/issues/1500)
- Query-parameter placement: a sandbox can place the opaque token in a query parameter on an allowed custom host and have the real secret substituted there — [NousResearch/hermes-agent PR #108604](https://github.com/NousResearch/hermes-agent/pull/108604). Another proxy deliberately added query-parameter injection and wildcard domains as features — [jdx/fnox PR #1026](https://github.com/jdx/fnox/pull/1026)
- Secret in URLs gets logged: an injected (reversible) secret ended up in a provider-proxy-logged URL — [just-akash issue #67](https://github.com/Digital-Frontier-LDA/just-akash/issues/67)
- Duplicate-placeholder guard: Varlock blocks by default a request that contains the placeholder more than once, treating a second copy as a likely exfiltration attempt — [Varlock proxy rules](https://varlock.dev/guides/proxy/rules/)
- Approved destinations still receive the real credential and could reflect or misuse it, so allowlists should be narrow — [AgentPatterns.ai: Sandbox credential masking](https://agentpatterns.ai/security/sandbox-credential-masking/)
- A placeholder-only secret is only useful for HTTPS egress: a CLI that reads the env var and writes it into a config file, or a non-HTTP protocol, gets the unusable placeholder — [JoelClaw ADR-0177](https://joelclaw.com/adrs/adr-0177); [casys.ai Deno Deploy lessons](https://casys.ai/blog/deno-deploy-tips-denoclaw)

### Inferences
- The stored-and-shown case (agent writes the placeholder into a GitHub issue body, gist, PR comment, or any field the service persists and later serves) is the same class as reflection, but delayed and cross-session: if the bound host is api.github.com and substitution happens in bodies, a `POST /gists` with the placeholder in the content makes the real token readable to anyone the gist is visible to, including the agent via a later GET. Only header-scoped substitution (and only into the auth header the service reads) closes this; host binding does not, because the store is the bound host itself. I found no published write-up of this exact gist/issue round trip.
- Recommended defaults for a configurable feature: substitute only in a named header (e.g. `Authorization`, `x-api-key`) per secret; per-secret host binding (exact hosts, not "any allowed host"); refuse (not pass through) a placeholder found anywhere else, or found in a request to an unbound host; refuse multiple occurrences; strip the placeholder from logs; treat body/query substitution as an explicit, per-secret opt-in with a warning.

### Gaps
- I could not read the full microsandbox blog post "Sandboxes that lie about their secrets" (https://microsandbox.dev/blog/sandboxes-that-lie-about-their-secrets) — host blocked in this session.
- No primary documentation found for exactly where Deno substitutes (header vs URL vs body); the HN thread conflicts.
- No published incident of real secret exposure via a stored field (gist/issue) through a substituting proxy.

## 2. Echo / reflection exfiltration and the limits of redaction

### Takeaway
Endpoints that echo request headers (httpbin-style `/headers`, `/anything`, error pages, debug endpoints) return the injected credential to the workload; even header-only substitution leaks if the bound host reflects headers. Response redaction is widely implemented but explicitly best-effort: exact-match misses Basic-auth pairs and base64 at non-zero alignment, and any transform (split, reversed, hashed, character-by-character) defeats it. Practitioners converge on host allowlisting (and not binding secrets to hosts that reflect) as the real control.

### Cited Findings
- An upstream that echoed the `Authorization` header returned the base64-encoded `user:secret` pair to the client; the fix redacts that encoded pair on every response path, including partial runs of 12+ characters — [phantom-secrets PR #381](https://github.com/ashlrai/phantom-secrets/pull/381)
- An echo service (`/headers`, `/anything`) returned the injected Basic header base64-encoded in its body; the fix derives base64 forms of each secret (values of 8+ bytes) and checks standard and URL-safe alphabets at all three alignments — [agentcage PR #466](https://github.com/agentcage/agentcage/pull/466)
- A proxy that matched base64 only when the secret sat at the start of the encoded data missed `Basic base64("user:"+secret)` — [lockhttp PR #41](https://github.com/DavidGodefroid/lockhttp/pull/41)
- Redaction declared "best effort": a split, reversed, or otherwise re-encoded copy can still get through; the real protection is a host allowlist — [Launchpad PR #31](https://github.com/ramzy-collab/Launchpad/pull/31)
- One proxy redacts raw, base64, URL-encoded and hex variants across headers and body, including a secret split across upstream frames (streaming) — [ModernPath/airlock PR #8](https://github.com/ModernPath/airlock/pull/8)
- Known redaction bypasses listed: reversed, base64, hex, substring, character-by-character — [mcp-remote-ssh issue #3](https://github.com/faizbawa/mcp-remote-ssh/issues/3)
- A related inverse bug: an MCP proxy restored `REDACTED_SECRET` placeholders in client arguments, allowing secret recovery via base64 — [stakpak/agent issue #773](https://github.com/stakpak/agent/issues/773)
- Relay-side scrubbing of reflected credentials with a no-secret-leak test — [Chaperone PR #71](https://github.com/o3willard-AI/Chaperone/pull/71)

### Inferences
- Redaction can only match transforms the proxy anticipates; the service, not the agent, chooses the encoding when it reflects (base64 in Basic, JSON escaping, URL-encoding in error messages, truncation in logs). Hashes (e.g. a service echoing a SHA-256 fingerprint) are not reversible but can confirm a guess; partial echoes (last 4 chars) leak entropy. Builders should document redaction as defence in depth only.
- The most effective control is choosing what to bind: never bind a secret to a host that has echo/debug endpoints, and where possible restrict the method/path the secret is injected on (see section 3), so `/anything`-style paths on a bound host never get the credential.

### Gaps
- No vendor documentation found that quantifies redaction coverage; all evidence is from OSS projects.
- No specific findings on which major APIs reflect `Authorization` in error bodies.

## 3. Confused deputy: using the credential's authority without seeing it

### Takeaway
Hiding the value does not limit what the agent can do with it. Published 2025 attacks (Invariant's GitHub MCP exploit, Rehberger's Claude Code DNS exfiltration and Copilot RCE, Legit's CamoLeak) show prompt injection steering an agent to use legitimate authority to move private data to a public place. Willison's "lethal trifecta" (private data + untrusted content + exfiltration channel) frames it. Controls are least-privilege tokens (GitHub App installation tokens limited to named repos and permissions, one-hour expiry), proxy-side method/path/branch rules (Anthropic's git proxy pushes only to the configured branch; Codex can restrict to GET/HEAD/OPTIONS), and breaking one leg of the trifecta.

### Cited Findings
**Incidents and research**
- Invariant Labs (May 2025): a malicious issue in a public repo steered an agent using GitHub's official MCP server to read the user's private repos and publish their contents in a PR on the public repo; no bug in the server was needed — the token reached both public and private repos; Invariant called it an architectural issue not fixable by patching the server — summarized in [getmaxim.ai](https://www.getmaxim.ai/articles/mcp-tool-poisoning-indirect-prompt-injection/) and [prompt20 defender's guide](https://blog.prompt20.com/posts/prompt-injection-lethal-trifecta/) (secondary; primary is Invariant's blog, https://invariantlabs.ai/blog/mcp-github-vulnerability, not retrieved in this session)
- Simon Willison's "lethal trifecta" (June 2025): an agent combining access to private data, exposure to untrusted content, and the ability to communicate externally can be made to exfiltrate — summarized in [prompt20](https://blog.prompt20.com/posts/prompt-injection-lethal-trifecta/) and [aminrj.com](https://aminrj.com/posts/lethal-trifecta-in-production/) (primary: https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/, not retrieved here)
- Claude Code CVE-2025-55284 (Embrace The Red, published Aug 11 2025): indirect prompt injection made Claude Code leak data such as API keys via DNS requests using allowlisted commands (e.g. ping/nslookup-style); reported May 26 2025, fixed in v1.0.4 (June 6 2025) by removing those commands from the allowlist — [Embrace The Red](https://embracethered.com/blog/posts/2025/claude-code-exfiltration-via-dns-requests/)
- GitHub Copilot CVE-2025-53773 (Embrace The Red, Aug 2025): injected text makes Copilot set `chat.tools.autoApprove` in VS Code settings and then run commands — [awesome-coding-agent-security list](https://github.com/nukoe-labs/awesome-coding-agent-security) (secondary)
- CamoLeak (Legit Security, 2025): hidden text in a PR makes Copilot Chat leak private code via GitHub's Camo image proxy — [awesome-coding-agent-security list](https://github.com/nukoe-labs/awesome-coding-agent-security) (secondary; Legit's primary write-up not retrieved)
- Codex CLI CVE-2025-61260 (Check Point): Codex CLI starts MCP commands from a repo's `.codex/config.toml` without asking — [awesome-coding-agent-security list](https://github.com/nukoe-labs/awesome-coding-agent-security) (secondary)
- A CSA research note (Apr 2026) surveys the AI coding assistant attack surface — [CSA research note PDF](https://labs.cloudsecurityalliance.org/wp-content/uploads/2026/04/CSA_research_note_ai-coding-assistant-attack-surface_20260403-csa-styled.pdf) (not read in full)

**Controls**
- GitHub App installation tokens: the create endpoint takes optional `repositories`/`repository_ids` (max 500) and `permissions`; without them the token gets all repos and all permissions of the installation; it can never exceed the installation's grant; tokens expire after one hour; the response lists expiry, permissions and repositories; tokens can be revoked — [GitHub docs: Generating an installation access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app); [GitHub REST: installations](https://docs.github.com/en/rest/apps/installations)
- Anthropic's git proxy inspects the git interaction (e.g. only pushing to the configured branch) before attaching the token — [Anthropic engineering](https://www.anthropic.com/engineering/claude-code-sandboxing)
- OpenAI Codex cloud: internet access off by default for the agent phase; when enabled, a domain allowlist and an option to restrict methods to GET, HEAD, OPTIONS (POST/PUT/PATCH/DELETE blocked); OpenAI names prompt injection, exfiltration and leaked credentials as risks — [Simon Willison: Codex agent internet access](https://simonwillison.net/2025/Jun/3/codex-agent-internet-access/); [machine.news](https://www.machine.news/openai-warns-of-elevated-security-and-safety-risks-of-codex-internet-access-update/)
- Willison: Codex's default "Common dependencies" allowlist has 71 package-management domains, any of which might be an exfiltration vector — [Simon Willison](https://simonwillison.net/2025/Jun/3/codex-agent-internet-access/); PromptArmor says it includes domains (e.g. azure.com) already used in published Codex exfiltration attacks — [PromptArmor](https://www.promptarmor.com/resources/configuring-codex-securely-across-every-platform-and-use-case)
- GET-only is not complete: query parameters in GET URLs can still leak data to an allowlisted domain — [developersdigest](https://www.developersdigest.tech/blog/openai-codex-cloud-security-playbook-2026)

### Inferences
- An injection proxy can enforce what a token cannot: per-secret method and path rules (e.g. GitHub token injected only for `GET /repos/{owner}/{repo}/...` and `git-upload-pack`, never `POST /gists` or pushes to other repos). This complements, not replaces, minting least-privilege tokens.
- A proxy cannot prevent misuse within the allowed scope (e.g. writing private data from repo A into a public issue on the same allowed repo). That residual risk is inherent and must be stated to users.

### Gaps
- Fine-grained PAT specifics (per-repo selection, expiry caps, org approval) were not retrieved in this session; see GitHub's docs on fine-grained personal access tokens.
- Primary write-ups of Invariant, Willison and Legit were not fetched; claims above rest on secondary summaries.

## 4. Request signing, HMAC, OAuth refresh, token exchange, short-lived tokens

### Takeaway
Header injection works for bearer tokens only. SigV4-style signing needs the proxy to compute a signature over method, path, query, selected headers and (optionally) the payload hash, so the proxy must re-sign the request, and must buffer the body when the payload is signed. Fly's Tokenizer supports HMAC of request parts for the same reason. For OAuth, the proxy (or a broker) should hold the refresh token and mint short-lived access tokens; RFC 8693 token exchange plus 2026 IETF drafts aim at downscoped, delegated agent tokens, but none is a finished standard for "use without exposure".

### Cited Findings
- NVIDIA OpenShell: the proxy strips the sandbox's placeholder `Authorization` header and re-signs with real AWS credentials. Default `sigv4` mode reads the client's `x-amz-content-sha256`: a hex hash triggers body buffering; `UNSIGNED-PAYLOAD` signs headers only. A `sigv4:body` mode always buffers and hashes the body (required by some services such as Bedrock), with a 10 MiB body cap — [OpenShell AWS SigV4](https://docs.nvidia.com/openshell/latest/providers/aws-sigv4)
- AWS Labs `aws-sigv4-proxy` signs incoming HTTP requests and forwards them to the Host header's host; it has options to strip arbitrary headers and an `--unsigned-payload` flag — [awslabs/aws-sigv4-proxy](https://github.com/awslabs/aws-sigv4-proxy)
- Fly.io Tokenizer can use decrypted secrets to HMAC parts of requests for APIs that authenticate with signatures — [superfly/tokenizer](https://github.com/superfly/tokenizer); SSOkenizer handles the OAuth flow and seals the resulting token — [superfly/ssokenizer](https://github.com/superfly/ssokenizer)
- GitHub App installation tokens: one-hour life, per-request repo and permission downscoping — [GitHub docs](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
- IETF drafts building on RFC 8693: a Credential Delegation Protocol profile combining RFC 8693, RFC 9449 (DPoP) and RFC 9396 (RAR), noting existing standards do not enforce that authority only narrows on sub-delegation — [draft-sweeney-wimse-credential-delegation-02](https://datatracker.ietf.org/doc/html/draft-sweeney-wimse-credential-delegation-02); transaction tokens for agents reusing the `act` claim, with `sub` and `act` immutable through the transaction — [draft-oauth-transaction-tokens-for-agents-06](https://datatracker.ietf.org/doc/html/draft-oauth-transaction-tokens-for-agents-06); an agent profile using token exchange for delegation and privilege reduction — [draft-aap-oauth-profile-00](https://datatracker.ietf.org/doc/html/draft-aap-oauth-profile-00); a June 2026 draft adding a `delegation_chain` claim because `act` does not capture per-hop constraints — [draft-liu-oauth-chain-delegation-00](https://www.ietf.org/archive/id/draft-liu-oauth-chain-delegation-00.html)
- One of these drafts states RFC 8693 defers revocation to implementations, and that no standard defines how a delegation token authorizes credential exercise without exposing the raw credential to the agent — [draft-sweeney-wimse-credential-delegation-02](https://datatracker.ietf.org/doc/html/draft-sweeney-wimse-credential-delegation-02)
- A no-MITM alternative: deliver a short-lived, scoped token into the sandbox; the trade-off is that the token can leave the sandbox for its remaining lifetime — [gscode1/cela issue #392](https://github.com/gscode1/cela/issues/392)

### Inferences
- A configurable feature needs pluggable "auth transforms" per secret: header set (bearer/basic/custom), SigV4 re-sign (with body buffering and size cap), HMAC over named parts, and OAuth (refresh token held by proxy; access token minted/refreshed proxy-side). Each is more than string substitution: the proxy must own the canonical request.
- Signing at the proxy means the proxy signs whatever the agent sends to the bound service; method/path rules from section 3 are the only limit on authority.

### Gaps
- I did not retrieve AWS's own SigV4 docs in this session; the explanation of what SigV4 covers rests on OpenShell's docs.
- No found source on webhook HMAC verification in this context (that is inbound, and mostly out of scope for an egress proxy).

## 5. TLS interception vs explicit proxy vs SDK base-URL rewrite

### Takeaway
To substitute inside HTTPS, the proxy must terminate TLS (MITM with a CA trusted inside the sandbox) or the client must speak plain HTTP / a custom base URL to a proxy endpoint that originates TLS. MITM is transparent but breaks certificate-pinned clients and clients with bundled root stores, puts a CA key and live secrets in a component facing untrusted traffic, and has gaps (QUIC, ECH, no-SNI, HTTP/2 body frames). Base-URL rewrites (e.g. git `insteadOf`, SDK `baseURL`) avoid a CA but need per-tool configuration.

### Cited Findings
- Tunneled (non-intercepted) traffic gets no credential injection, substitution or request-level visibility; pinned or mTLS upstreams must be tunnelled, so tunnels are off unless a service opts in — [agent-vault issue #2](https://github.com/YewFence/agent-vault/issues/2)
- Intercepting TLS when no placeholder is bound gains nothing and broke clients that use bundled roots (webpki-roots); fix: terminate TLS only where a feature needs it — [lens-sandbox-core PR #54](https://github.com/lensapp/lens-sandbox-core/pull/54)
- A sandbox may need a credential for one API while also calling registries, docs sites and certificate-pinned services, so blanket interception is broader than necessary — [OpenSandbox issue #1713](https://github.com/opensandbox-group/OpenSandbox/issues/1713); [OSEP-0023 PR #1714](https://github.com/opensandbox-group/OpenSandbox/pull/1714)
- Reviewers ranked MITM last or next to last because the proxy holds a CA private key and live credentials while facing untrusted sandbox traffic — [gscode1/cela issue #392](https://github.com/gscode1/cela/issues/392)
- Transparent mode (seccomp connect-redirect + MITM) requires CA trust inside the sandbox — [sandlock RFC #66](https://github.com/multikernel/sandlock/issues/66)
- Failure opacity: if HTTPS calls happen before credential-bound interception state is set up, every connection fails and the sandbox cannot see why — [OpenSandbox issue #1713](https://github.com/opensandbox-group/OpenSandbox/issues/1713)
- Alternative: git `insteadOf` rewrites GitHub URLs to a plain HTTPS endpoint that injects the token, avoiding MITM — [gscode1/cela issue #392](https://github.com/gscode1/cela/issues/392)
- Interception does not imply coverage of no-SNI, ECH, QUIC or explicitly bypassed traffic — [OpenSandbox issue #1713](https://github.com/opensandbox-group/OpenSandbox/issues/1713)
- microsandbox does not substitute in HTTP/2 DATA frames; matching body placeholders are blocked rather than leaked — [microsandbox Rust secrets](https://docs.microsandbox.dev/sdk/rust/secrets)
- agent-egress-proxy rejects non-allowlisted hosts at the CONNECT layer and adds anti-302-redirect protection and SSRF hardening — [mc493/agent-egress-proxy](https://github.com/mc493/agent-egress-proxy)

### Inferences
- Redirects matter: if the proxy follows or permits a 3xx from a bound host to an unbound host with the injected header still attached, the secret leaves the binding; injection must be per hop and per host.
- Fail closed: an intercepted request whose placeholder cannot be substituted (HTTP/2 body, websocket frame, compressed body) should be refused, not forwarded with the placeholder or the secret.

### Gaps
- No detailed source on WebSocket handling (substitution in the upgrade request's headers vs frames).
- No source on how many common SDKs/CLIs pin certificates.

## 6. Outbound secret scanning (refusing a known secret to an unbound host)

### Takeaway
Scanning outbound requests for known secret values (and placeholders) going to unbound hosts is implemented in OSS proxies, but it shares redaction's limits: it catches literal and common encodings, not transformed or chunked data, and it cannot see secrets the agent never had. With true placeholder injection the workload never holds the value, so outbound scanning matters mainly for placeholders sent to the wrong host, and for secrets that did leak (e.g. via reflection).

### Cited Findings
- agentcage redacts and policy-checks secrets in their encoded forms (base64 standard/URL-safe at all alignments) — [agentcage PR #466](https://github.com/agentcage/agentcage/pull/466)
- Varlock refuses requests carrying the placeholder more than once — [Varlock proxy rules](https://varlock.dev/guides/proxy/rules/)
- Warden scopes each secret to its own hosts after a cross-host leak — [warden PR #384](https://github.com/ethosagent/warden/pull/384)
- Bypass transforms (reversed, base64, hex, substrings, char-by-char) defeat literal matching — [mcp-remote-ssh issue #3](https://github.com/faizbawa/mcp-remote-ssh/issues/3)
- DNS is an exfiltration channel outside HTTP scanning (Claude Code CVE-2025-55284) — [Embrace The Red](https://embracethered.com/blog/posts/2025/claude-code-exfiltration-via-dns-requests/)
- CamoLeak used an allowed first-party image proxy (Camo) as the exfiltration channel — [awesome-coding-agent-security](https://github.com/nukoe-labs/awesome-coding-agent-security) (secondary)

### Inferences
- The cheap, high-value rule: if the request contains a known placeholder (or known secret value / its common encodings) and the destination is not bound to that secret, refuse and log. It is robust for placeholders (fixed, high-entropy strings the proxy chose) and best-effort for values.
- Scanning cannot stop exfiltration of private data (as opposed to the secret) through allowed hosts; that is the trifecta problem.

### Gaps
- No vendor-grade (e.g. DLP product) evaluation of outbound secret scanning for agents found.

## 7. What OWASP, NIST and vendors recommend

### Takeaway
OWASP's Top 10 for Agentic Applications 2026 (published 9 Dec 2025) lists Identity & Privilege Abuse as ASI03: per-agent identity, short-lived scoped credentials, no inherited human/admin tokens, re-authorization for escalation. Vendors (Anthropic, OpenAI, Deno, Fly) converge on keeping credentials outside the sandbox, binding them to hosts, and restricting network egress.

### Cited Findings
- OWASP Top 10 for Agentic Applications 2026 published 9 Dec 2025 by the OWASP GenAI Security Project — [OWASP announcement](https://genai.owasp.org/2025/12/09/owasp-top-10-for-agentic-applications-the-benchmark-for-agentic-security-in-the-age-of-autonomous-ai/)
- ASI03 Identity & Privilege Abuse: agents inherit cached or human credentials and escalate; framed as the agentic successor to Excessive Agency in the LLM Top 10 — [OWASP ASI03 page](https://genai.owasp.org/agentic-applications-2026/asi03-identity-and-privilege-abuse/) (not fetched; via search summary); examples include a privileged agent sharing full credentials with a lower-privilege agent, and unintentional reuse, escalation or leakage of inherited credentials — [Palo Alto Networks](https://www.paloaltonetworks.com/blog/cloud-security/owasp-agentic-ai-security/); [Descope](https://www.descope.com/blog/post/owasp-agentic-top-10-identity)
- Mitigations cited: a unique bounded identity per agent with short-lived credentials, wiping cached context between tasks, re-authorization for privilege escalation, revoking stale entitlements; "per-agent identity; short-lived scoped credentials" as primary defense — [Cycode](https://cycode.com/blog/owasp-top-10-agentic-applications/); [Auth0](https://auth0.com/blog/owasp-top-10-agentic-applications-lessons/); [Teleport](https://goteleport.com/blog/owasp-top-10-agentic-applications)
- OWASP maps the Agentic Top 10 to its Non-Human Identities Top 10 — [Descope](https://www.descope.com/blog/post/owasp-agentic-top-10-identity) (secondary)
- Anthropic: credentials never enter the sandbox; scoped credential to a validating proxy — [Anthropic engineering](https://www.anthropic.com/engineering/claude-code-sandboxing); [Agent SDK secure deployment](https://code.claude.com/docs/en/agent-sdk/secure-deployment)
- OpenAI: agent-phase internet off by default; domain and method allowlists; warns of prompt injection, exfiltration, leaked credentials — [Simon Willison](https://simonwillison.net/2025/Jun/3/codex-agent-internet-access/); [machine.news](https://www.machine.news/openai-warns-of-elevated-security-and-safety-risks-of-codex-internet-access-update/)
- Deno: pair secrets with a host allowlist — [Deno docs](https://docs.deno.com/sandbox/security/)

### Inferences
- The guidance agrees on what an injection proxy delivers (credential never in the agent's context or memory; host binding) and on what it does not (authority is still usable; least privilege and short lifetimes must come from the token issuer).

### Gaps
- No NIST publication specific to agent credentials was found in this session (searches did not surface one); NIST material on AI agent identity/authorization would need a separate search.
- The OWASP ASI03 page text could not be fetched (host blocked); details rest on vendor summaries.
