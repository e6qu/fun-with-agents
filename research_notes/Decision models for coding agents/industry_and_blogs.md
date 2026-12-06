# Decision models, small classifiers and LLM routers/gates in AI coding agents: industry and blog sources

Method note (applies to every section): this session's network allowed full-page fetches only from anthropic.com and code.claude.com. openai.com, unite.ai, mixed-news.com, simonwillison.net and arxiv.org would not resolve, so they have to be allowed in the session's network settings to be read in full. Every other source below is cited from search-engine result summaries, not from reading the page. Those claims are marked "(search summary)" where it matters and should be spot-checked before quoting exact figures. Vendor numbers are marked **self-reported**. Research date: 2026-12-06.

## Q1. OpenAI's Decisions API (gpt-6-luna, `POST /v1/decisions`)

### Takeaway
OpenAI launched the Decisions API at DevDay 2026. It returns a typed answer chosen from a fixed set (no prose) for routing, classification, guardrails and an agent's next action. It runs only on gpt-6-luna and is billed for input tokens only. Secondary reports put it at about 0.10 USD per 1M input tokens, with about 150 ms latency claimed against about 1.6 s for a normal Luna call. Sources disagree on availability dates. I found no independent benchmark of the API itself. The closest is academic work on "System-1" decision models, mostly on the competitor Jev.

### Cited Findings
- **Primary page:** "Build more responsive apps with the Decisions API." OpenAI says it focuses Luna's intelligence on questions with bounded answers, returns typed answers rather than prose, and delivers answers "up to 10x faster than GPT-6 Luna through the Responses API." The page says the API is generally available. (Search summary; fetch blocked.) — [OpenAI](https://openai.com/index/decisions-api/)
- **Status timeline:** public beta began 2026-10-06 and general availability followed on 2026-10-22, with gpt-6-luna "currently the only supported model" per OpenAI developer docs. — [Unite.ai (GA)](https://www.unite.ai/openai-makes-decisions-api-generally-available-with-gpt-6-luna/); [Unite.ai (beta)](https://www.unite.ai/openai-releases-decisions-api-in-public-beta-powered-by-gpt-6-luna/); [AI Learning Guides](https://ailearningguides.com/openai-decisions-api-build-responsive-apps/)
  - **Conflicting reports:** early coverage calls it a "limited preview," and Vercel calls it public beta. — [Vercel DevDay 2026 page](https://vercel.com/i/openai-devday-2026)
  - **Early access errors:** testers reported that a standard API key still got a 403 error ("Decision API is not enabled for this user") on 2026-10-02, and there was no docs page at the time. — [explainx](https://www.explainx.ai/blog/openai-decisions-api-gpt-6-luna-devday-2026)
- **Documentation gap:** the gpt-6-luna model page's 18-row endpoint-support table does not list the Decisions route, and the "10x" claim has no attached benchmark. — [Mixed News](https://mixed-news.com/en/openai-decisions-api-beta-gpt-6-luna-endpoint-table/)
- **Pricing:**
  - Unite.ai reports 0.10 USD per 1M input tokens, 0.01 USD per 1M cached input tokens, and no output-token charge. — [Unite.ai](https://www.unite.ai/openai-makes-decisions-api-generally-available-with-gpt-6-luna/)
  - OpenRouter lists a "GPT-6 Luna Decisions" route at the same input rate. — [OpenRouter](https://openrouter.ai/openai/gpt-6-luna-decisions)
  - Before launch, explainx and lmspedia reported that no pricing had been published (as of 2026-09-30). This is consistent with pricing arriving at beta or GA. — [explainx](https://www.explainx.ai/blog/openai-decisions-api-gpt-6-luna-devday-2026); [lmspedia](https://lmspedia.org/openai-decisions-api/)
- **Latency:** a DevDay slide reportedly shows about 150 ms for Decisions against about 1.6 s for a standard GPT-6 Luna call (**self-reported**). For comparison, OpenRouter measured Jev at 0.21 s P50 and 0.34 s P95 (as of 2026-10-01). — [Firecrawl: Decisions API vs Jev](https://www.firecrawl.dev/blog/openai-decisions-api-vs-jev); [NYU Shanghai RITS](https://rits.shanghai.nyu.edu/ai/openais-decisions-api-picks-answers-instead-of-writing-them/)
- **Question and answer types:**
  - Developers define a question with a finite set of allowed answers and pass text or image context.
  - Named uses are classifying content, routing requests and choosing an agent's next action. Vercel adds scoring evidence against a rubric.
  - Vercel AI Gateway's OpenAI-compatible Decisions endpoint is text-only, while the direct OpenAI endpoint also accepts images.
  - Source: [Vercel](https://vercel.com/i/openai-devday-2026)
  - Other guides describe three answer forms (probability, one choice from a set, or a score on ordered levels) and inputs of text, images, JSON and conversation history, with "up to 400 questions per request." These are secondary guides, so these details are unverified. — [Rezolve.ai guide](https://www.rezolve.ai/blog/openai-decisions-api); [Hugging Face community blog](https://huggingface.co/blog/sora-2/openai-decisions-api-luna-model-a-practical-guide)
- **Agent and coding use cases:**
  - Preview users used it to route requests to a model, tool, agent or business queue, and to flag risky tool calls for deeper review.
  - Example guardrail question: "does this tool call touch production data?"
  - Sources: [Promact](https://promactinfo.com/blogs/openais-decisions-api-why-the-next-ai-model-your-agents-need-doesnt-write-a-single-word/); [codexworkshop.com](https://www.codexworkshop.com/research/openai-decisions-api-luna-agent-routing); [AlphaSignal](https://alphasignal.ai/news/openai-s-decisions-api-promises-routing-answers-10x-faster-for-developers)
- **SDK example:** an end-to-end IT-ticket routing example uses `client.decisions.create(model="gpt-6-luna", ...)`. — [Rezolve.ai](https://www.rezolve.ai/blog/openai-decisions-api)
- **Agents SDK proposal (most coding-agent-relevant artifact found):** GitHub issue #5353 on openai-agents-python proposes Decisions API support. It describes an "auto-mode tool risk gate" that classifies each call to a guarded function tool before execution, then blocks it or sends it to human approval. A reject mode adds a tool input guardrail so the risky call never runs. This is a proposal, not shipped code. — [GitHub issue](https://github.com/openai/openai-agents-python/issues/5353)
- **Other DevDay 2026 announcements:** the Decisions API launched alongside an expanded Agents API and plugin extensions. — [TechJack Solutions](https://techjacksolutions.com/ai-brief/openai-decisions-api-agents-api-managed-infrastructure/); [Emergent](https://emergent.sh/news/openai-devday-2026)
- **Third-party explainers (unverified):** [eesel.ai](https://www.eesel.ai/blog/openai-decisions-api); [datastudios.org](https://www.datastudios.org/post/openai-decisions-api-gpt-6-luna-pricing-speed-examples); [ccleaks.com](https://ccleaks.com/news/how-to-use-the-openai-decisions-api-oct-2026). ccleaks and similar sites are low-reliability aggregators.

### Inferences
- OpenAI's positioning (bounded answers, no output tokens, about 10x lower latency) maps directly onto coding-agent decision points such as tool-risk gating, routing and "is the task done." The only coding-specific artifact found, though, is a community SDK proposal, not an OpenAI-published coding example.
- Input-only pricing means cost grows with the context sent (for example a whole transcript). Gate designs that trim context, as Anthropic's auto-mode classifier does, matter for cost as well as security.

### Gaps
- I could not read OpenAI's own docs or pricing page, so the exact request and response schema, rate limits, per-question pricing and calibration claims are unverified.
- I found no independent latency or accuracy benchmark of the Decisions API specifically, and no OpenAI-published coding-agent (Codex) use of it.
- The "two models gpt-6-sol and gpt-6-luna" wording in one Unite.ai passage conflicts with the "Luna only" claim and is unresolved.

## Q2. The "System One" decision-model idea, other hosted decision/classifier APIs, routers and guardrail products

### Takeaway
"System One" / "decision model" is now a recognized product class: generation-free models that return typed, ideally calibrated decisions. TypeSafe AI's Jev (around September 2026) is presented as the first, and OpenAI Decisions is the second big entrant. Open alternatives (for example Laya) and an active arXiv literature exist. Independent evaluation finds real but smaller-than-advertised savings when these models are used as gates.

Routers (Not Diamond, OpenRouter Auto, Martian and others) and guardrail frameworks (NeMo Guardrails) are adjacent. They claim 20-85% cost savings or about 1.4x detection gains, but an independent paper finds some routers route by popularity rather than predicted quality.

### Cited Findings
- **Jev / TypeSafe AI concept:**
  - "System One" models return typed decisions and probabilities, not text, for routing, classification and gating.
  - API: `POST /v1/systemone`. You send a state plus several questions about the same state in one request.
  - Calibration is described as a property of groups of predictions, not a guarantee for any single answer.
  - Sources: [TypeSafe docs](https://docs.typesafe.ai/concepts/system-one); [LangChain blog: building a harness with Jev](https://www.langchain.com/blog/building-a-harness-with-jev); [MarkTechPost, 2026-09-19](https://www.marktechpost.com/2026/09/19/typesafe-ai-releases-jev/)
- **LangChain framing:** use an LLM for open-ended reasoning and generation, and Jev for "fast, structured decisions along the way." — [LangChain](https://www.langchain.com/blog/building-a-harness-with-jev)
- **Jev pricing:** about 0.042 USD per 1M input tokens with free output. One aggregator mislabels this as "per decision." — [developersdigest](https://www.developersdigest.tech/blog/typesafe-jev-system-one-models-release-guide-2026); [apimaster](https://apimaster.ai/blog/jev-api)
- **Jev benchmarks (self-reported):**
  - TypeSafe demo: Jev answered in 0.114 s for 0.000081 USD, against GPT-5.6 Terra at 8.566 s for 0.013880 USD ("193.6x faster, 444.6x cheaper").
  - Accuracy on TypeSafe's 4-workflow benchmark was about 67.8% (first version), later 76.0% at 0.0001 USD per case.
  - Reviewers note that the benchmarks were built by TypeSafe and scored against the averaged answers of two large LLMs, not human labels, and that TypeSafe concedes it cannot prove the price is unsubsidized.
  - Sources: [eesel.ai Jev review](https://www.eesel.ai/blog/typesafe-jev-review); [DataCamp](https://www.datacamp.com/blog/system-one-models-jev); [regolo.ai](https://regolo.ai/jev-and-system-one-models-benchmarks-open-source-alternatives-and-when-to-use-them/)
- **Head-to-head:** a Firecrawl post compares the OpenAI Decisions and Jev architectures. — [Firecrawl](https://www.firecrawl.dev/blog/openai-decisions-api-vs-jev)
- **Community list:** a curated list of System One models (Jev, OpenAI Decisions, open and hosted alternatives, SDKs, benchmarks). — [awesome-system-one](https://github.com/raullenchai/awesome-system-one)
- **Independent evaluation: "Fast Models, Slow Evidence" (arXiv 2610.02267, Jiawei Li, Oct 2026):**
  - Paired evaluation of Jev against open-weight Laya across 11 agent-harness decision points.
  - Jev beats Laya on 9 of 11. They tie on RAG-relevance gating, and neither beats chance on zero-shot model routing.
  - Used as gates, savings are capped by the share of irrelevant retrievals: a perfect gate saves at most about 58% in the synthetic mix.
  - The author corrected a first draft whose 45.1% and 57.7% figures were classification accuracy, not savings.
  - The author recommends using the gate to trigger *more* retrieval rather than to skip generation.
  - Laya flips about 30% of answers when option order is reversed.
  - Sources: [arXiv abs](https://arxiv.org/abs/2610.02267); [HTML v1](https://arxiv.org/html/2610.02267v1); [code: sys1-eval](https://github.com/David-DL-Space/sys1-eval)
- **Related academic work:**
  - Operon-S1 found savings shrank once the decision model's own cost was counted. — [arXiv 2610.41350](https://arxiv.org/pdf/2610.41350v1)
  - Loop-triggered routing for System-1 agents. — [arXiv 2611.25363](https://arxiv.org/html/2611.25363)
  - Interface attacks on System One models (DICE). — [arXiv 2610.14404](https://arxiv.org/pdf/2610.14404)
  - Evidence-competition attacks (S1-Evo). — [arXiv 2611.16937](https://arxiv.org/pdf/2611.16937)
  - "One System-1 for the decision points of any agent workflow." — [arXiv 2611.23751](https://arxiv.org/pdf/2611.23751)
  - Digital nudges on decision models. — [arXiv 2611.09264](https://arxiv.org/pdf/2611.09264)
- **Router vendor claims (self-reported):**
  - Not Diamond claims 20%+ savings in general and 30%+ on its coding router. It works with Claude Code as a recommendation layer through your own gateway.
  - Augment's router is bundled into Augment's platform, and an internal benchmark reportedly matches the strongest single model at lower cost per task.
  - Entelligence's coding router (early access) claims 30%+ savings.
  - Sources: [Bito: best model routers for coding agents 2026](https://bito.ai/blog/best-ai-model-routers-for-coding-agents-in-2026/); [Entelligence](https://www.entelligence.ai/blogs/9-best-llm-routers-and-model-routing-tools-in-2026)
- **Other router reports:**
  - OpenRouter Auto Router is powered by Not Diamond. A DEV guide claims "40-85% cost reductions with no measurable quality loss" but cites no studies. — [DEV Community](https://dev.to/shaam_ai/llm-model-routing-in-2026-the-guide-every-team-should-read-4a8c)
  - In an agentgateway semantic-routing test (2026-07-17), 40% of coding requests still went to the expensive model, presented as evidence that savings were not a blanket downgrade. — [agentgateway](https://agentgateway.dev/blog/2026-07-17-semantic-routing-llm-costs/)
- **Router skepticism:** "Dynamic LLM Routers are Often Misguided" (arXiv 2610.02762) finds the OpenRouter router families choose the most popular model per task type, routing by popularity rather than predicted quality. — [arXiv](https://arxiv.org/pdf/2610.02762)
- **Other agentic routing research:** [TwinRouterBench](https://arxiv.org/pdf/2605.18859); [RSI-Router](https://arxiv.org/pdf/2609.34712); [AgentBaton](https://arxiv.org/pdf/2610.35959)
- **NVIDIA NeMo Guardrails:**
  - Has tool-call rails (validate emitted tool calls against declared tools) and tool-result rails. The built-in flows require the opt-in, experimental IORails engine, "optimized for low-latency input, output, and tool rails." A blocked call returns a refusal with no executable tool calls. — [NeMo docs: tool calling](https://docs.nvidia.com/nemo/guardrails/v0.25.0/configure-guardrails/guardrail-catalog/tool-calling.md); [engine feature support](https://docs.nvidia.com/nemo/guardrails/reference/engine-feature-support)
  - NVIDIA claims that up to 5 GPU-accelerated guardrails run in parallel raise detection 1.4x while adding about 0.5 s of latency (**self-reported**). — [NVIDIA blog](https://developer.nvidia.com/blog/measuring-the-effectiveness-and-performance-of-ai-guardrails-in-generative-ai-applications/)

### Inferences
- The industry splits into three layers:
  - Decision models (typed, cheap, per-question) for in-loop gates.
  - Routers that pick which LLM handles a turn.
  - Guardrail frameworks: policy plus classifiers around I/O and tool calls.
- Coding-agent vendors mostly build these internally (see Q3) rather than buy hosted decision APIs.
- The independent evidence suggests decision-model gates help most where the downside of a wrong "skip" is small. Zero-shot model routing by a generic decision model performed at chance in the one paired study.

### Gaps
- Martian and RouteLLM had no 2025-2026 coding-agent-specific write-ups in my results.
- Guardrails AI's agent and tool-call features were not covered by the results.
- I found no independent benchmark of NeMo IORails tool-rail latency.

## Q3. How coding-agent products use small/fast models for internal decisions

### Takeaway
Every major coding agent now has small-model or classifier components. The best-documented are:
- **Anthropic:** Claude Code auto mode, a two-stage transcript classifier plus a prompt-injection probe with published FPR/FNR figures, and Haiku-class "background" calls.
- **OpenAI:** Codex's guardian / auto-review approval subagent.
- **Cursor:** Tab next-edit model trained with online RL, and fast-apply speculative edits.
- **Cognition/Windsurf:** SWE-grep fast-context retrieval models.
- **GitHub:** Copilot "auto" model routing with a 10% discount.

### Cited Findings
**Claude Code auto mode (Anthropic; launched 2026-03-24 as research preview; engineering post 2026-03-25, John Hughes)** — fetched primary source: [Anthropic Engineering](https://anthropic.com/engineering/claude-code-auto-mode); also [announcement](https://www.anthropic.com/news/claude-code-auto-mode), [docs](https://code.claude.com/docs/en/auto-mode), [config docs](https://code.claude.com/docs/en/auto-mode-config)
- **Architecture:** an input-layer prompt-injection probe screens tool results before the agent sees them. An output-layer transcript classifier (runs on Sonnet 4.6) gates tool calls before they execute.
- **Tiers:**
  - Tier 1: built-in safe-tool allowlist plus user settings.
  - Tier 2: in-project file operations, which skip the classifier to avoid its latency.
  - Tier 3: the classifier handles shell commands, web fetches, subagent spawns and out-of-project filesystem operations.
- **Two stages:**
  - Stage 1 is a fast single-token yes/no filter told to "err on the side of blocking."
  - Stage 2 runs chain-of-thought reasoning only on stage-1 flags, to cut false positives. Its prompt is almost entirely a cache hit from stage 1.
- **"Reasoning-blind by design":** the classifier sees only user messages and tool calls. Assistant prose and tool outputs are stripped, which is the main prompt-injection defense at that layer. Including assistant messages and tool results *hurt* performance on the overeagerness test set.
- **Published numbers (self-reported):**

| Dataset | Stage 1 only | Full pipeline |
|---|---|---|
| Real internal traffic (n=10,000), false-positive rate | 8.5% | 0.4% |
| Real overeager actions (n=52), false-negative rate | 6.6% | 17% |
| Synthetic exfiltration (n=1,000), false-negative rate | 1.8% | 5.7% |

  - Anthropic: "The 17% false-negative rate on real overeager actions is the honest number."
  - Most misses involved the classifier spotting the danger but misjudging whether user consent covered that action's blast radius.
  - The motivation cited: users approve 93% of manual permission prompts.
- **Deny-and-continue:** a denial goes back to the agent as a tool result with a reason. Three consecutive or 20 total denials escalate to the human. Headless `claude -p` terminates instead.
- **Subagents:** the classifier checks delegation outbound (it can deny) and checks the returned action history (it can only warn).
- **Rule pruning:** entering auto mode drops permission rules that grant arbitrary code execution, such as blanket shell access and wildcarded interpreters. — [Anthropic announcement](https://www.anthropic.com/news/claude-code-auto-mode)
- **Reported bypass:** in August 2026 Johann Rehberger (Embrace the Red) reportedly published a chain that got auto mode to run attacker code from a downloaded archive. Secondary source; unverified. — [MindStudio](https://www.mindstudio.ai/blog/what-is-claude-code-auto-mode-permission-classifier)
- **Commentary:** [Simon Willison](https://simonwillison.net/b/9394); [codepointer Substack](https://codepointer.substack.com/p/claude-code-permission-system-for)

**Claude Code small-model "background" calls (2025 reverse engineering, so may be outdated)**
- **Bash prefix detection:** proxy logs show bash command-prefix detection sent to Haiku (`claude-3-5-haiku-20241022`). The prompt asks for `command_injection_detected` on suspicious commands, for example `` git status`ls` ``. This makes it a first-pass "is this command safe/what prefix to allow-list" classifier. — [Mario Zechner, cchistory (2025-08-03)](https://mariozechner.at/posts/2025-08-03-cchistory/); [Zechner slides (2025-09-11)](https://mariozechner.at/uploads/2025-09-11-claude-code-anonymous-vienna/slides.html); [Kir Shatrov](https://kirshatrov.com/posts/claude-code-internals); [XPN / SpecterOps (2025-11-21)](https://specterops.io/blog/2025/11/21/an-evening-with-claude-code/)
- **Other tiny prompts:** Claude Code front-loads tiny targeted prompts (titles, topic checks, summaries) to the small model. — [OutSight AI on Medium](https://medium.com/@outsightai/peeking-under-the-hood-of-claude-code-70f5a94a9a62)
- **Current docs:** prompt hooks default to "the model Claude Code uses for background functionality," which confirms a distinct small or background model slot still exists. — [Claude Code hooks docs (fetched)](https://code.claude.com/docs/en/hooks)

**OpenAI Codex CLI: guardian / auto-review (third-party docs only; no official OpenAI page in the results)**
- **Mechanism:** approval requests (network access, writes outside the workspace, MCP tool approvals) go to a reviewer subagent, an independent LLM instance, instead of the user. The workspace-write sandbox stays on (`--approve-for-me`).
- **Escalation:** repeated denials interrupt the turn.
- **Naming and history:** the model slug is reportedly `codex-auto-review` (since April 2026), and `guardian_subagent` is the legacy name for `auto_review`. Version history is inconsistent across sources (v0.115 "Smart Approvals," v0.122, 0.147).
- **Caveats:** when the OS sandbox is unavailable, review depends on the model choosing to escalate. Guardian verdicts should be treated as a filter, not a guarantee.
- **Sources:** [Daniel Vaughan 2026-04-20](https://codex.danielvaughan.com/2026/04/20/codex-cli-guardian-approval-configuring-auto-review-policies/); [2026-05-07](https://codex.danielvaughan.com/2026/05/07/codex-cli-granular-approval-policies-auto-review-subagent-autonomous-secure-workflows/); [guardian output schema 2026-04-10](https://codex.danielvaughan.com/2026/04/10/guardian-output-schema-enterprise-compliance/); [blakecrosley guide](https://blakecrosley.com/guides/codex)

**Cursor**
- **Tab model trained with online RL (2025-09-12, self-reported):**
  - The new Tab model makes 21% fewer suggestions with a 28% higher accept rate. It is the default.
  - It is trained with policy gradients. Cursor chose this over filtering suggestions after a model score, because it wanted the model not to produce bad suggestions in the first place.
  - Simplified reward: +0.75 accepted, -0.25 shown-and-rejected, 0 not shown (a 25% acceptance threshold).
  - Fresh on-policy rollouts take 1.5-2 h per step. The model handles over 400M requests per day.
  - This is effectively a learned "should I show a suggestion" decision built into the generator.
  - Source: [Cursor blog: tab-rl](https://cursor.com/blog/tab-rl)
- **Fusion Tab model:** predicts edits and "jumps" to the next location. — [Cursor: A new Tab model](https://cursor.com/blog/tab-update)
  - A secondary article reports context growing from 5,500 to 13,000 tokens and latency falling from 475 to 260 ms. — [Medium](https://medium.com/data-science-collective/how-cursor-actually-works-c0702d5d91a9)
- **Instant Apply (2024):**
  - A specialised full-file edit model reaches about 1000 tok/s (about 3500 char/s) on a 70B model via "speculative edits." — [Cursor blog](https://cursor.com/blog/instant-apply)
  - A third party says the most detailed post was later removed. — [Bind AI](https://blog.getbind.co/2024/10/02/how-cursor-ai-implemented-instant-apply-file-editing-at-1000-tokens-per-second/)

**Cognition / Windsurf (about October 2025, self-reported)**
- SWE-grep and SWE-grep-mini are RL-trained models for multi-turn fast context retrieval, powering the "Fast Context" subagent.
- Claims: over 2,800 tok/s, retrieval quality that matches frontier models, and "20x faster" (Russell Kaplan: "higher retrieval quality in <1/10th the latency").
- Reportedly up to 8 parallel tool calls per turn for up to 4 turns, served on Cerebras.
- Sources: [Cognition blog](https://cognition.com/blog/swe-grep); [Kaplan on X](https://x.com/russelljkaplan/status/1978911094224691505); [Cerebras case study](https://www.cerebras.ai/blog/case-study-cognition-x-cerebras)

**GitHub Copilot "auto" model selection (model routing)**
- **Rollout:**
  - VS Code public preview 2025-09-15. — [changelog](https://blog.github.com/changelog/2025-09-15-auto-model-selection-for-copilot-in-vs-code-in-public-preview/)
  - JetBrains, Xcode and Eclipse 2025-11-18. — [changelog](https://github.blog/changelog/2025-11-18-auto-model-selection-for-copilot-in-jetbrains-ides-xcode-and-eclipse-in-public-preview/)
  - Copilot CLI 2026-04-17. — [changelog](https://github.blog/changelog/2026-04-17-github-copilot-cli-now-supports-copilot-auto-model-selection/)
  - Cloud agent 2026-05-14. — [changelog](https://github.blog/changelog/2026-05-14-copilot-cloud-agent-supports-auto-model-selection/)
- **Discount and limits:** paid plans get 10% off the model multiplier (a 1x model costs 0.9 premium requests). On the cloud agent, auto usage is not affected by weekly rate limits.
- **Tiers:** on 2026-09-14, auto gained user-selectable Efficiency, Balance and Intelligence tiers, billed by the model auto picks. — [changelog](https://blog.github.com/changelog/2026-09-14-configure-cost-and-quality-in-copilot-auto-model-selection/)

### Inferences
- **Recurring design pattern:**
  - A cheap allowlist or deterministic tier first.
  - A fast, biased-to-block single-token classifier.
  - An expensive reasoning pass only on flags.
  - Deny-and-continue with escalation caps.
- Anthropic published FPR and FNR figures for this design; it is the most transparent example of a decision-model gate in a coding agent.
- Anthropic's finding that showing the classifier *less* context (no assistant text, no tool output) improved results is directly relevant to gate design with any decision API.
- Cursor's RL result suggests training the generator to abstain can beat bolting a post-hoc filter onto it.

### Gaps
- I found no 2025-2026 primary sources on the following:
  - Cline/Roo, Aider, Devin, Amp (oracle), OpenHands, Factory or Augment internal classifiers.
  - Compaction triggers or "task done" checks as separate models.
  - Morph or Relace fast-apply models.
- Search results on those were empty or off-topic.
- No official OpenAI documentation of Codex auto-review was retrieved.

## Q4. Hooks ecosystems and community recipes that call a small model as a gate

### Takeaway
Claude Code, Cursor and Codex all support hooks. Claude Code and Cursor both support **prompt-type hooks**, where a small model, Haiku by default in Claude Code, judges an event and returns allow/deny or ok/reason.

The most common community recipe is a Stop hook that asks Haiku whether the task is really done, and otherwise feeds the reason back so the agent continues. Reported pitfalls are infinite loops (capped), silent misconfiguration, and fail-open defaults.

### Cited Findings
- **Claude Code docs (fetched):**
  - `type: "prompt"` hooks "send a prompt to a Claude model for single-turn evaluation. The model returns its decision as JSON."
  - `type: "agent"` hooks spawn a subagent with Read, Grep and Glob to verify conditions (experimental).
  - Fields: `prompt` (with a `$ARGUMENTS` placeholder) and an optional `model`, which defaults to the background-functionality model.
  - Default timeouts are 30 s for prompt hooks and 60 s for agent hooks. At most 12 prompt or agent hooks run concurrently.
  - Source: [code.claude.com/docs/en/hooks](https://code.claude.com/docs/en/hooks)
- **Stop-hook behaviour:**
  - A negative verdict `{"ok": false, "reason": "..."}` becomes Claude's next instruction and the turn continues. The return format is `{"ok": true}` or `{"ok": false, "reason": ...}`.
  - Capped at 8 consecutive blocks to prevent loops. `stop_hook_active` can be checked in command hooks.
  - Introduced around Claude Code 2.0.41.
  - Sources: [setec.rs: prompt-based stop hooks](https://claude-blog.setec.rs/blog/prompt-based-stop-hooks); [wmedia.es](https://wmedia.es/en/tips/claude-code-prompt-hooks-judgment); [Amit Kothari](https://amitkoth.com/claude-code-stop-hooks/)
- **Events that accept prompt hooks (per a third-party guide):** PreToolUse, PostToolUse, PostToolUseFailure, PostToolBatch, PermissionRequest, PermissionDenied, Stop, SubagentStop, TaskCreated, TaskCompleted, TeammateIdle, UserPromptSubmit, UserPromptExpansion.
  - Gotcha: a malformed prompt hook, or one on an unsupported event, silently disappears instead of raising an error.
  - Source: [ShipWithAI](https://shipwithai.io/blog/claude-code-hooks-beyond-shell-scripts)
- **Community recipes:**
  - "The Stop Hook That Won't Let Claude Lie to You" uses a Stop-hook verifier against false "done" claims. — [Brain Bytes Substack](https://codingwithroby.substack.com/p/the-stop-hook-that-wont-let-claude)
  - A large example collection, including LLM-backed hooks. — [disler/claude-code-hooks-mastery](https://github.com/disler/claude-code-hooks-mastery)
  - A guide showing `"model": "claude-haiku-4-5"`, noting that Haiku is cheap but not free. — [insights.reinventing.ai guide](https://insights.reinventing.ai/ai-agent-harnesses/guides/claude-code-hooks-guide)
- **Cursor hooks:**
  - `beforeShellExecution` supports `"type": "prompt"`, for example "Does this command look safe? Only allow read-only operations."
  - Output: `{ "permission": "allow" | "ask" | "deny", "user_message", "agent_message" }`.
  - Hook failures (crash, timeout, invalid JSON) **fail open** by default; `failClosed: true` reverses this.
  - Sources: [Cursor hooks docs](https://prod.cursor.com/docs/hooks); [ntorres.dev schema reference](https://ntorres.dev/blog/cursor-hooks-json-guide); [Endor Labs examples](https://github.com/endorlabs/cursor-hook-examples)
- **Cross-tool comparison:** hooks in Claude Code, Cursor and Codex "enforce what rules can't." — [DEV Community](https://dev.to/eliran_kotzero_e1781dc487/hooks-in-claude-code-cursor-and-codex-enforce-what-rules-cant-4ni2)
- **Windsurf:** Cascade Hooks shipped in November 2025. — [digitalapplied](https://www.digitalapplied.com/blog/windsurf-swe-1-5-cascade-hooks-november-2025)

### Inferences
- Vendors have turned the "small model as gate" pattern into first-class config: prompt hooks with a cheap default model.
- In practice the main uses are:
  - Stop or "task done" verification, which is the most-reported win.
  - Shell-command safety judges.
- Fail-open defaults (Cursor) and silent misconfiguration (Claude Code) are recurring operational risks for gate reliability.

### Gaps
- I found no measured success rates (for example the share of false "done" claims caught) for community Stop-hook judges; reports are anecdotal.
- I found no verified PreToolUse LLM-judge recipe with numbers.
- Codex hooks details were not retrieved.

## Q5. Essays and arguments on classifiers and LLM-as-judge gates in agents

### Takeaway
The main argument (Willison) is that probabilistic detectors of prompt injection are inadequate as a security boundary, and that architecture (break the "lethal trifecta") is required. Classifier gates therefore help with *overeager/accidental* harm but should not be trusted alone against adversaries.

On judge construction, Husain and Yan argue for binary pass/fail judges aligned to an expert's critiques and measured with classification metrics, not raw agreement. Anthropic's 17% FNR disclosure is a concrete industry example of why.

### Cited Findings
- **Willison's "lethal trifecta" (2025-06-16):** private data plus exposure to untrusted content plus external communication.
  - He reportedly calls guardrail products that stop "95%" of attacks a failing grade in security, comparing them to a SQL-escaping function that works 95% of the time.
  - Recommended fix: ensure no single session holds all three capabilities (taint tracking, dual-LLM pattern).
  - Original post not fetched; wording via secondary sources.
  - Sources: [simonwillison.net (original)](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/); [Arcjet](https://arcjet.com/learn/lethal-trifecta); [AI Weekly](https://aiweekly.co/alerts/willison-names-lethal-trifecta-behind-ai-agent-data-leaks); [prompt20 defender's guide](https://blog.prompt20.com/posts/prompt-injection-lethal-trifecta/)
- **Anthropic's design echoes this:** the auto-mode classifier strips tool outputs so it never sees injected text. Anthropic argues the two layers compound, because an attack must evade the probe *and* trick the classifier. Its exfiltration test set still shows 5.7% FNR. — [Anthropic Engineering](https://anthropic.com/engineering/claude-code-auto-mode)
- **Over-defense in injection detectors:** InjecGuard benchmarks and mitigates over-defense (false positives) in prompt-injection guardrail models. — [arXiv 2410.22770](https://arxiv.org/pdf/2410.22770)
- **Hamel Husain on LLM judges ("Critique Shadowing," Oct 2024):**
  - Have a domain expert make binary pass/fail calls with written critiques.
  - Use the critiques as few-shot examples for the judge, and iterate until the judge agrees with the expert.
  - He argues against 1-5 scales.
  - Sources: [hamel.dev llm-judge](https://hamel.dev/blog/posts/llm-judge/); [Willison link post 2024-10-30](https://simonwillison.net/2024/Oct/30/llm-as-a-judge); [Evals FAQ PDF](https://hamel.dev/blog/posts/evals-faq/evals-faq.pdf)
  - He warns that raw agreement misleads: if errors occur in 5% of cases, an always-pass judge scores 95% agreement and catches nothing. — [systemdesign.one guest post](https://newsletter.systemdesign.one/p/how-to-build-llm-judge)
- **Eugene Yan:** a review of research on LLM-evaluators that prefers binary outputs because they improve evaluator performance and allow classification metrics (precision and recall). — [eugeneyan.com/writing/llm-evaluators](https://eugeneyan.com/writing/llm-evaluators/)
- **Router skepticism:** independent evidence that routers can route by popularity rather than quality. — [arXiv 2610.02762](https://arxiv.org/pdf/2610.02762)
- **Decision-model gates:** they save less than naive accounting suggests once the decision model's own cost and the ceiling of skippable work are counted. — [arXiv 2610.02267](https://arxiv.org/abs/2610.02267); [Operon-S1](https://arxiv.org/pdf/2610.41350v1)

### Inferences
- **Practical guidance in the material, for coding-agent decision gates:**
  - Treat them as reducers of accidental harm and friction, not security boundaries. Sandbox and capability restriction remain the boundary.
  - Make them binary or typed.
  - Evaluate them with FPR and FNR on real traffic, as Anthropic did, rather than accuracy or agreement.
  - Account for the gate's own cost and latency when claiming savings.

### Gaps
- Not covered by my search results or not reachable: Latent Space, Chip Huyen, Interconnects (Nathan Lambert) and Simon Willison's original text.
- I found no Substack or Medium post with original measurements of an LLM-judge gate inside a coding agent beyond Anthropic's own numbers and the arXiv System-1 papers.
