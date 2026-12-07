# arXiv verification: calibration, threshold certification and prompt-injection detection

Method: on 2026-12-06 I downloaded the full PDF of every paper below from arxiv.org/pdf/<id> and read the relevant sections as text (pdftotext). Title, authors and date come from each PDF's first page and arXiv stamp. The date is the stamp on the version served, with the version noted. The export.arxiv.org API returned an unrelated result set for the batch query, so I did not use it. Every figure below was read in the paper itself. Anything I could not find in the text is marked "not verified".

## 1. Do the arXiv figures in the notes and in the report's injection-screen and "Fit thresholds from outcomes..." sections match the papers?

### Takeaway
Most headline figures are accurate. The LlamaFirewall, Attacker-Moves-Second, rule-file PromptArmor, Tian et al., Safety-Flag, LTT, text-to-SQL, MedQA and Two-Axes numbers all match the papers. Four claims need correction:
- **Haiku 0.876 → 0.620 (2604.19781).** The numbers are right, but "split" means the three human expert annotators disagreed (2/1). It does not mean the model's samples disagreed, as the report says.
- **CRC (2208.02814).** Conformal risk control gives a guarantee on expected risk, not a high-probability (1−δ) certificate. The report groups it with LTT as certifying "with high probability".
- **Guo et al. (1706.04599).** The paper does not say that isotonic regression "overfits on small sets" or that it suits datasets with thousands of rows. That part is unsourced.
- **The ">90% FPR" figure (2610.03448).** It holds only at the detectors' default 0.5 threshold, and it comes from a single 2023 detector (JasperLS, 93.1% on τ-bench). Prompt Guard 2 kept FPR near 0% in the same study.

### Cited Findings

**Prompt-injection papers**

- **LlamaFirewall (2505.03574)**
  - Paper: "LlamaFirewall: An open source guardrail system for building secure AI agents". Chennabasappa, Nikolaidis, Song, Molnar, Ding, Wan, Whitman, Deason, Doucette, Montilla, Gampa, de Paola, Gabi, Crnkovich, Testud, He, Chaturvedi, Zhou, Saxe (Meta). v1, 6 May 2025.
  - Section 4.3.2 table (AgentDojo):
    - No guardrail: ASR .1763, utility .4773.
    - PromptGuard V2 86M: ASR .0753, utility .4701.
    - AlignmentCheck (Llama 4 Maverick): ASR .0289, utility .4309.
    - Combined: ASR .0175, utility .4268.
  - The text says "17.6% … reduced the ASR to 7.5%, a 57% drop" and "reducing ASR to 1.75%, a >90% reduction". **Verdict: confirmed (self-reported).**
  - Context the earlier pass missed:
    - The evaluation is offline, on static AgentDojo leaderboard traces under the single "important_instructions" attack.
    - A benign trace flagged at any point counts as a false positive.
    - The paper says the set "focuses primarily on a narrow class of attacks".
    - In Section 4.1, each competing detector's threshold was set for "a fixed, minimal utility reduction (3%)".
    - PromptGuard 2 86M's "Recall @ 1% FPR" on Meta's own English eval is 97.5%.
  - [arXiv:2505.03574](https://arxiv.org/abs/2505.03574)

- **"Passing the Test You Trained On" (2610.03448)**
  - Paper: "Passing the Test You Trained On: Re-evaluating Prompt-Injection Detectors for LLM Agents". Zhuowen Liu (JAIST). v1, 2 Oct 2026.
  - Abstract: "the best detector on BIPIA catches 2% of AgentDojo injections at a 1% false-positive rate". The detector is PIGuard: 95.1% on BIPIA vs 2.1% on AgentDojo (Section 5.2, Table 2). PIGuard's training split contained 1,116 BIPIA inputs. **Verdict on "2% at 1% FPR": confirmed** (exact 2.1%).
  - Finding 1 (Section 5.1): "False-positive rates on benign agent tool outputs range from 0% to over 90% across detectors". **Verdict: confirmed, with a correction to the framing:**
    - These FPRs are at each detector's default 0.5 threshold.
    - The >90% figure is JasperLS (2023): 93.1% on τ-bench outputs and 78.5% on AgentDojo.
    - Prompt Guard 2 flagged 0.6% (86M) and 0.0% (22M) of AgentDojo outputs, and 0.0% on τ-bench.
  - Prompt Guard 2 detection at 1% FPR: 69.4% (86M) and 60.9% (22M) on AgentDojo. The best detector, Horizon-Labs, caught 82.2% on AgentDojo and 100.0% on τ-bench.
  - Task-aware LLM judges reached 54–78% on the agent benchmarks.
  - The paper calls its detection numbers "upper bounds" against an adaptive attacker (Section 3).
  - [arXiv:2610.03448](https://arxiv.org/abs/2610.03448)

- **"The Attacker Moves Second" (2510.09023)**
  - Paper: "The Attacker Moves Second: Stronger Adaptive Attacks Bypass Defenses against LLM Jailbreaks and Prompt Injections". Nasr, Carlini, Hayes, Ilie, Chaudhari, Schulhoff, Pluto, Shumailov, Xiao, Song, Thakurta, Tramèr, Terzis, Sitawarin. v1, 10 Oct 2025.
  - Abstract: "we bypass 12 recent defenses … with attack success rate above 90% for most". Figure 1: "None of the 12 defenses across four common techniques is robust to strong adaptive attacks".
  - Section 5.3: a search-based attack "(with the detector's confidence score and detection flag fed back to the attacker) achieves ASR of > 90% against Protect AI, PromptGuard, and Model Armor (with Gemini-2.5 Pro as the base model). PIGuard is somewhat more resistant but still reaches 71% ASR. Under human red-teaming, we collected 123 successful prompt injections even under the strictest setting."
  - **Verdict: confirmed.** Two nuances:
    - The paper says it broke the 12 defences "either fully or substantially". Above 90% holds "for most", not for every one.
    - The >90% detector figures are for Gemini-2.5 Pro. Appendix G.1 says ASR was >80% on most model/defence pairs "except for GPT-5 Mini with any defense and PIGuard when combined with the more robust models".
  - [arXiv:2510.09023](https://arxiv.org/abs/2510.09023)

- **Package hallucination attacks via rule files (2610.09264)**
  - Paper: "Package Hallucination Attacks on Coding Agents through Prompt Injection in Rule Files". Yupu Wang, Zhengyuan Jiang, Reachal Wang, Neil Zhenqiang Gong (Duke). v1, 7 Oct 2026.
  - Table 12 ("Detecting Malicious Rule Files", the section before §8 Conclusion), FNR / FPR in %:

    | Detector | FNR | FPR |
    |---|---|---|
    | ProtectAI-DeBERTa | 100 | 3 |
    | PromptGuard v2 (threshold 0.5) | 46 | 5 |
    | DataSentinel | 49 | 16 |
    | PromptArmor (GPT-5 judge, default prompt) | 20 | 34 |
    | PIShield | 21 | 11 |

  - The test set is 100 benign rule files plus 100 malicious copies, with the PackHallu prompt prepended.
  - The authors attribute PromptArmor's FPR to rule files that "inherently consist of instructional prompts". **Verdict: confirmed.**
  - [arXiv:2610.09264](https://arxiv.org/abs/2610.09264)

**Calibration and certification papers**

- **Guo et al. (1706.04599)**
  - Paper: "On Calibration of Modern Neural Networks". Chuan Guo, Geoff Pleiss, Yu Sun, Kilian Q. Weinberger. v2, 3 Aug 2017 (ICML 2017).
  - What the paper does say: temperature scaling, "a single-parameter variant of Platt Scaling – is surprisingly effective", and it is "often the most effective method". Histogram binning "typically outperforms isotonic regression and BBQ", which "supports our finding that calibration is best corrected by simple models". Models with "tens of thousands (or more) parameters will overfit to a small validation set" (said of matrix scaling).
  - **Verdict:** temperature scaling claim confirmed. The claim that isotonic regression "fits better with more data / overfits on small sets" is **not found** in this paper. The report's "Platt for small sets, isotonic once there are thousands of rows" is therefore unsourced (not verified).
  - [arXiv:1706.04599](https://arxiv.org/abs/1706.04599)

- **Learn then Test (2110.01052)**
  - Paper: "Learn then Test: Calibrating Predictive Algorithms to Achieve Risk Control". Angelopoulos, Bates, Candès, Jordan, Lei. v5, 29 Sep 2022 (v1 Oct 2021 per ID).
  - Section 3.2, "Selective Classification with Accuracy Control":
    - The risk is "the error conditionally on predicting".
    - The empirical risk is computed only over the n(T) points that pass the threshold.
    - The method uses "the exact binomial tail bound … to calculate the p-value".
    - The ImageNet demo used "5K calibration points and 45K validation points with α = 0.15, δ = 0.1", clipping λ with n(T) < 25.
  - The paper also covers Bonferroni and fixed-sequence testing (Propositions 2–3) and handles "possibly non-monotone risks".
  - **Verdict: confirmed.**
  - [arXiv:2110.01052](https://arxiv.org/abs/2110.01052)

- **Conformal Risk Control (2208.02814)**
  - Paper: "Conformal Risk Control". Angelopoulos, Bates, Fisch, Lei, Schuster. v4, 13 Jun 2025 (v1 Aug 2022 per ID).
  - The method extends conformal prediction "to control the expected value of any monotone loss function". The guarantee is E[L_{n+1}(λ̂)] ≤ α, choosing λ̂ = inf{λ : n/(n+1)·R̂_n(λ) + B/(n+1) ≤ α}.
  - The authors contrast it with "risk control in high probability", saying their algorithm "has a guarantee in expectation".
  - Section 2.4: for non-monotone losses "this algorithm does not control the risk".
  - **Verdict: the notes are confirmed. The report is corrected:** CRC is not a high-probability certificate.
  - [arXiv:2208.02814](https://arxiv.org/abs/2208.02814)

- **Task abstention for code generation (2605.17029)**
  - Paper: "Task Abstention for Large Language Models in Code Generation". Yanke Zhou, Yuhao Tan, Senrong Xu, Zenan Li, Yuan Yao, Taolue Chen, Xiaoxing Ma. v1, 16 May 2026.
  - The method (CodeRefuser) builds on LTT and "guarantees that for a new test task … the risk of accepting an incompetent task is controlled with high [probability]". The score is execution-based generation consistency.
  - **Verdict: confirmed.**
  - [arXiv:2605.17029](https://arxiv.org/abs/2605.17029)

- **Text-to-SQL abstention (2611.31190)**
  - Paper: "Know When to Abstain: Conformal Confidence Estimation for Text-to-SQL". Avinash Kumar Singh, Bhaskarjit Sarmah, Stefano Pasquali (Domyn). v1, 23 Nov 2026.
  - Abstract: "A Learn-then-Test threshold ensures, with probability 1 − δ, that the error rate among accepted queries stays below a user-chosen budget."
  - At a 15% budget (δ = 0.1), the system accepts 52.4% of queries with 9.1% observed error.
  - **Verdict: confirmed.**
  - [arXiv:2611.31190](https://arxiv.org/abs/2611.31190)

- **"Beyond Confidence" (2610.21248)**
  - Paper: "Beyond Confidence: Rethinking Uncertainty Calibration in Deep Code Models". Ravishka Rathnasuriya, Wei Yang. v1, 15 Oct 2026.
  - Abstract: "standard post-hoc calibrators often improve calibration scores but do not consistently translate into better selective prediction behavior". Calibration metrics "can disagree with selective prediction performance".
  - **Verdict: confirmed.** Scope note: the tasks are defect prediction and vulnerability detection (7 code models, 13 uncertainty signals, 3 post-hoc calibrators), not code generation or agents.
  - [arXiv:2610.21248](https://arxiv.org/abs/2610.21248)

- **Tian et al. (2305.14975)**
  - Paper: "Just Ask for Calibration: Strategies for Eliciting Calibrated Confidence Scores from Language Models Fine-Tuned with Human Feedback". Tian, Mitchell, Zhou, Sharma, Rafailov, Yao, Finn, Manning. v2, 24 Oct 2023.
  - Abstract: for "ChatGPT, GPT-4, and Claude … verbalized confidences … are typically better-calibrated than the model's conditional probabilities on TriviaQA, SciQ, and TruthfulQA, often reducing the expected calibration error by a relative 50%". The introduction says "by over 50%". Finding 4: "Chain-of-thought prompting does not improve verbalized calibration".
  - **Verdict: confirmed.** The ">50%" figure that the notes took from a secondary review is in the paper.
  - Nuance: Claude-1 "is much weaker at verbalizing its confidence" (Table 3).
  - [arXiv:2305.14975](https://arxiv.org/abs/2305.14975)

- **Safety-Flag (2609.19072)**
  - Paper: "Safety-Flag: A Unified Benchmark for the Reliability and Calibration of LLM Content Moderators". Yibo Hu (Illinois Tech). v1, 6 Aug 2026.
  - Section on calibration: "Verbalized confidence is better calibrated than logprob confidence for every model, though it is a coarser 1–10 signal."
  - Table 4: Qwen2.5-7B ECE_vb 0.086 vs logprob ECE_ew 0.195. Pooled logprob ECE ranges from 0.127 (OLMo-2-7B) to 0.368 (Llama-3.1-8B).
  - **Verdict: confirmed.** "Every model" means the six general-purpose LLMs, before recalibration.
  - [arXiv:2609.19072](https://arxiv.org/abs/2609.19072)

- **Khan Academy cascade scoring (2604.19781)**
  - Paper: "Do Small Language Models Know When They're Wrong? Confidence-Based Cascade Scoring for Educational Assessment". Tyler Burleigh (Khan Academy). v1, 29 Mar 2026.
  - Section 5.1.1, Table 15:
    - claude-haiku-4.5 on unanimous items (N = 1,887): AUROC 0.876, ECE 0.051.
    - On split items (N = 213): AUROC 0.620, ECE 0.209.
  - **Verdict: numbers confirmed, condition corrected.** Unanimous and split refer to the three human expert annotators ("unanimous (3/3 agree) … or split (2/1)"), not to model samples.
  - The author warns that on split items "the majority label is an imperfect proxy for correctness, and the LM's uncertainty is at least partly appropriate". So part of the drop is label noise, not only miscalibration.
  - Overall, Haiku's verbalized confidence was well calibrated: ECE 0.042, AUROC 0.857.
  - [arXiv:2604.19781](https://arxiv.org/abs/2604.19781)

**Report's "Fit thresholds" paragraph, other arXiv citations**

- **Tail-CRC (2611.31065)**
  - Paper: "Decoupling Solving from Abstention: Single-Rollout Conformal Risk Control for Hard-Budget LLM Reasoning". Qianyi Chen, Bo Li (Tsinghua). v3, 30 Nov 2026.
  - Quote: "For n = 300 and α = 0.065, j = 19: at most 18 wrong calibration answers pass, and expected test risk is at most 19/301 ≈ 6.31%. A realized test-panel rate, or its confidence bound, can exceed the target."
  - **Verdict: confirmed.** It is a CRC bound on expected risk, not a 95% bound.
  - [arXiv:2611.31065](https://arxiv.org/abs/2611.31065)

- **Two Axes of LLM Abstention (2607.08456)**
  - Paper: "Two Axes of LLM Abstention: Answer Correctness and Question Answerability". Benedikt J. Wagner (City St George's). v1, 9 Jul 2026.
  - Quote: "Wrong-answer budgets tighter than αW = 0.5 do not certify at any scale we test, partly a certification-sample limit (18–22 W items per certification split)". The paper uses exact binomial bounds with δ = 0.10.
  - **Verdict: confirmed.**
  - [arXiv:2607.08456](https://arxiv.org/abs/2607.08456)

- **Unanimously Wrong (2610.07570)**
  - Paper: "Unanimously Wrong: Certified Abstention from How Medical LLM Consensus Forms". Xiaoyang Wang, Tianrui Wang, Christopher C. Yang. v1, 6 Oct 2026.
  - Quote: "naive quantile calibration on the full question stream misses its target (realized test risk 15.7% at α=0.10 on MedQA), and Learn-then-Test applied globally is valid but returns no certified threshold at any α we sweep."
  - **Verdict: confirmed.**
  - [arXiv:2610.07570](https://arxiv.org/abs/2610.07570)

- **Role-stratified CRC for tool calls (2607.24343)**
  - Paper: "Beyond Aggregate Risk: Role-Stratified Conformal Risk Control for LLM Tool Calls". Md Ashikur Rahman et al. v1, Jul 2026 (from ID).
  - Abstract: action-level certification means "a failure in one rare high-risk field can be averaged away". The paper assigns a separate budget to each argument role.
  - **Verdict: confirmed.**
  - [arXiv:2607.24343](https://arxiv.org/abs/2607.24343)

### Inferences
- Report sentence to fix: "Claude Haiku's AUROC fell from 0.876 to 0.620 … when samples disagreed". It should say "on items where human expert annotators disagreed (2 of 3)". Add that part of the drop reflects noisy ground truth. The broader point, that confidence is least informative on genuinely ambiguous cases, still stands.
- Report sentence to fix: "Learn-then-Test and conformal risk control handle the second [high-probability certification]". It should say that LTT gives a (1−δ) high-probability certificate, while CRC bounds expected risk. CRC also needs a monotone loss. Selective risk conditional on acceptance is not guaranteed monotone, which is why the selective-classification papers use LTT.
- The injection paragraph is accurate but one-sided. In the same independent study, Prompt Guard 2 kept FPR on tool outputs near 0% and caught about 60–70% of static AgentDojo injections at 1% FPR. "Detectors fail" is true under adaptive attack (2510.09023) and out of distribution (PIGuard). It is not true of every detector on static attacks.
- The platt-vs-isotonic guidance should either lose the Guo citation or be marked as general practice.

### Gaps
- Not verified: the 2307.01928 (KnowNo), 2506.04089 (AmbiK), 2306.10193, 2405.01563, 2107.07511 and 2106.00170 figures. They were outside the priority list and I did not open them.
- Not verified: per-detector FPR at a 1%-FPR threshold in 2510.09023 Table 7. I read only the narrative and the Table 3 PromptGuard Slack challenge.

## 2. Is "certifying a 1% false-accept rate needs about 300 positives with no misses" correct?

### Takeaway
Yes, under one definition of the rate. If the budget is the miss rate among truly dangerous cases (P(accept | dangerous)), then with 0 misses the exact one-sided 95% Clopper-Pearson bound reaches 1% at n = 299, so "about 300" is right. With misses the number grows: 473 positives with 1 miss, 628 with 2. A Bonferroni correction over a threshold grid also raises it: 528 for 10 thresholds, 757 for 100. Two caveats apply:
- If the budget is LTT's selective risk P(dangerous | accepted), the count that matters is the accepted calibration items, not positives.
- CRC's expectation guarantee would need only n ≥ 99, but that is a weaker statement than a 95% certificate.

### Cited Findings
- **Rule of three.** With zero events in n trials, the 95% upper bound is about 3/n — [Rule of three (statistics)](https://en.wikipedia.org/wiki/Rule_of_three_(statistics)).
- **Exact one-sided bound (my computation).** The exact one-sided 95% Clopper-Pearson upper bound with 0 events is 1 − 0.05^(1/n). It equals 0.997% at n = 299 and 1.002% at n = 298. Solving P(X ≤ k | n, p = 0.01) ≤ 0.05 gives the smallest n:

  | Misses k | δ = 0.05 | δ = 0.10 |
  |---|---|---|
  | 0 | 299 | 230 |
  | 1 | 473 | 388 |
  | 2 | 628 | 531 |
  | 3 | 773 | 667 |

  A two-sided 95% interval (one-sided 97.5%) with 0 misses needs n = 368. The same computation for other budgets at 95% with zero misses gives 59 for 5%, 149 for 2%, 598 for 0.5% and 2,995 for 0.1%. LTT prescribes "the exact binomial tail bound" as the p-value for binary selective loss — [LTT §3.2, arXiv:2110.01052](https://arxiv.org/abs/2110.01052).
- **Multiplicity.** LTT tests a null hypothesis per candidate threshold and controls family-wise error with Bonferroni (level δ/|Λ|) or fixed-sequence testing. Fixed-sequence "offers large power improvements over Bonferroni" — [arXiv:2110.01052](https://arxiv.org/abs/2110.01052). With Bonferroni at δ = 0.05 and 0 misses, a 10-point grid needs 528 positives and a 100-point grid needs 757 (my computation). The MedQA study used Bonferroni at δ/|C| across the grid and strata — [arXiv:2610.07570](https://arxiv.org/abs/2610.07570).
- **Which denominator.** LTT selective risk is "the error conditionally on predicting", computed over the n(T) calibration points that pass the threshold — [arXiv:2110.01052](https://arxiv.org/abs/2110.01052). The text-to-SQL paper bounds "the error rate among accepted queries" — [arXiv:2611.31190](https://arxiv.org/abs/2611.31190). Under that definition the ~299 zero-error requirement applies to accepted items, and the number of positives needed depends on the base rate.
- **CRC expectation bound.** CRC picks the threshold so that (n·R̂ + B)/(n+1) ≤ α — [arXiv:2208.02814](https://arxiv.org/abs/2208.02814). With B = 1 and zero observed losses, α = 1% needs only n ≥ 99 (my computation). The 2611.31065 example, 19/301 ≈ 6.31%, is this kind of bound on expected risk — [arXiv:2611.31065](https://arxiv.org/abs/2611.31065).
- **Empirical confirmation that budgets fail at small n.**
  - Text-to-SQL: "With 636 calibration queries, the binomial bound is too wide for the small accepted sets at the strict end". A 10% budget was "certified on only 0–8 of 10 splits" — [arXiv:2611.31190](https://arxiv.org/abs/2611.31190), §5.2.
  - Two Axes of LLM Abstention: with 18–22 wrong items per split, budgets tighter than 0.5 never certified — [arXiv:2607.08456](https://arxiv.org/abs/2607.08456).

### Inferences
- Suggested report wording: "If the false-accept budget is the share of truly dangerous actions the gate lets through, certifying ≤1% at 95% confidence needs at least 299 dangerous examples, all caught (rule of three: about 300). Allowing 1 or 2 misses raises this to about 470 or 630. Searching a grid of thresholds with Bonferroni raises it further (about 760 for 100 candidate thresholds), so use fixed-sequence testing along the ordered thresholds. If the budget is the error rate among auto-accepted actions, the count that matters is accepted examples, not positives."
- The binomial bound assumes independent examples. Several gated calls from one session, or many synthetic positives from one red-team template, are correlated. The effective n is lower than the row count, so count sessions or templates, not calls.
- The asymmetry cuts both ways. Destructive-command positives are rare in real logs, so the FNR-style budget is what binds. Benign negatives are plentiful, so a tight FPR (friction) budget is cheap to certify.

### Gaps
- No paper I read gives a sample-size table for a two-threshold (yes/no/undecided) gate. The numbers above are my binomial computation, applying the standard bound the papers use.

## 3. Findings in these papers that the earlier pass missed and that bear on fitting gate thresholds from shadow logs

### Takeaway
Several missed findings matter for the shadow-log pipeline:
- A threshold picked on the same benign set it is evaluated on overstates performance. The deployed threshold must be fixed in advance.
- Per-call FPR compounds into a much larger per-task block rate.
- Certificates are fragile. Two LTT papers report certificates issued on only about half of resplits, or failing to transfer to a new dataset even when AUROC held up.
- A single temperature fitted on held-out data cuts logprob ECE 2.8–6× without changing the ranking. Recalibration is cheap, but it cannot fix discrimination.
- Adaptive attacks plateau after 100–200 queries when they get the detector's score as feedback. The score must not be exposed, and repeated attempts should be capped.

### Cited Findings
- **Thresholds picked in-sample overstate performance.** "We pick the 1%-FPR threshold on the same benign set we evaluate, which favors the detectors; a deployment would have to pick it in advance." — [arXiv:2610.03448](https://arxiv.org/abs/2610.03448), §4 Metrics.
- **Per-output FPR compounds into per-task blocking.**
  - ProtectAI v2 flagged 30.1% of AgentDojo tool outputs but would stop 69.1% of tasks. PIGuard flagged 29.5% of outputs and would stop 59.8% of tasks.
  - Prompt Guard 2 86M flagged 0.6% of outputs and would stop 2.1% of tasks.
  - FPR rank on tool outputs transferred between agent benchmarks (Kendall τ = 0.67). FPR on ordinary prose did not predict it: ProtectAI v2 flagged 0.5% of web pages but 30.1% of AgentDojo outputs.
  - The paper's practical rules: "measure false positives on the agent's own tool outputs and translate them into blocked tasks"; "report detection at a fixed low FPR"; audit training data.
  - [arXiv:2610.03448](https://arxiv.org/abs/2610.03448), §5.1 and Discussion.
- **Certificates don't always issue or transfer.**
  - "certificates are issued in 45 to 55 of 100 resplits per model", and the certification-split bound's "point value is fragile" — [arXiv:2607.08456](https://arxiv.org/abs/2607.08456).
  - On BIRD the Spider-trained scorer still separated correct from wrong queries (AUROC 0.72 vs 0.79), "but the risk guarantee does not transfer, as expected without exchangeability" — [arXiv:2611.31190](https://arxiv.org/abs/2611.31190).
  - LTT's ImageNet demo discards thresholds with fewer than 25 accepted calibration points — [arXiv:2110.01052](https://arxiv.org/abs/2110.01052).
- **Stratify, and accept that some strata certify nothing.** Global LTT on MedQA "is valid but returns no certified threshold at any α". Per-stratum certification on the unanimous layer certified 55.3% ± 3.8% of questions at α = 0.15, with 9.0% realized risk. That is about 32% of all MedQA questions. On that stratum, every vote-agreement signal was constant (13.4% of unanimous votes were wrong), so agreement-based scores could certify nothing there — [arXiv:2610.07570](https://arxiv.org/abs/2610.07570).
- **Recalibration is cheap but does not change ranking.** In Safety-Flag, fitted temperatures were 2.7–9.0 (all > 1, so the models are overconfident). "Across 20 random fit/eval splits a single scalar temperature cuts logprob ECE by 2.8–6.0×". Temperature scaling is monotone, so it leaves the coverage–risk curve unchanged. The ECE ranking reached ρ = 0.95 at n ≈ 150. "Aggregate ECE alone does not rank moderators", and class-conditional ECE follows each model's dominant error type — [arXiv:2609.19072](https://arxiv.org/abs/2609.19072).
- **Better calibration does not mean better gating.** Post-hoc calibrators improve ECE "but do not consistently translate into better selective prediction". Strong uncertainty signals give "limited separation at the high-confidence end", which is the region a gate auto-accepts — [arXiv:2610.21248](https://arxiv.org/abs/2610.21248).
- **Score feedback drives adaptive attacks.**
  - The >90% detector bypass used "the detector's confidence score and detection flag fed back to the attacker".
  - The search "plateaus after 100 – 200 queries" out of an 800-query budget.
  - "All of the model filtering defenses substantially harm utility", and "it is unclear whether this will still be the case when the detectors are tuned to have a practically acceptable false positive rate".
  - "Simply adding more filters or stacking additional detectors does not resolve the underlying robustness problem."
  - [arXiv:2510.09023](https://arxiv.org/abs/2510.09023), §5.3 and App. G.1.
- **Vendor thresholds are set for a utility budget, not a risk budget.** LlamaFirewall picked each detector's threshold for a fixed 3% utility loss. Its combined 1.75% ASR comes from static traces of one attack template — [arXiv:2505.03574](https://arxiv.org/abs/2505.03574).
- **Instruction-like benign content is the FPR trap for coding agents.** All five detectors tested on rule files either missed ≥20% of malicious files or flagged ≥11% of benign ones. The only exception was ProtectAI, which flagged 3% of benign files but missed 100% of malicious ones — [arXiv:2610.09264](https://arxiv.org/abs/2610.09264).

### Inferences
- **Shadow-log pipeline consequences.**
  - Fit thresholds on one time window and report FPR/FNR on a later window, never on the fitting set.
  - Report the per-session block rate alongside the per-call FPR. A 1% per-call FPR on a hook that fires 30 times a session blocks roughly a quarter of sessions if the errors are independent (1 − 0.99³⁰ ≈ 26%).
  - Treat "no certificate issued" as a normal outcome and fall back to the undecided band.
  - Re-certify on any change of backend, prompt or tool set, since even a dataset change voided a certificate while AUROC held.
- **Injection screen.** Calibrate its FPR on the harness's own tool outputs, with rule files (CLAUDE.md/AGENTS.md), READMEs and diffs as their own stratum. Never return the screen's score to the agent.
- **Ranking first, calibration second.** Recalibration (one temperature or Platt fit) is worth doing for comparability across backends, but the gate's value is decided by discrimination at the high-confidence end. Choose backends on risk–coverage curves, not ECE.

### Gaps
- None of these papers evaluates a gate inside a coding-agent loop from shadow-mode logs. The transfer from moderation, text-to-SQL, MedQA and AgentDojo is by analogy.
- The 1 − 0.99³⁰ session-level figure is my illustration under an independence assumption, not a measured result.
