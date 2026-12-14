# Benchmarks

This page lists the measurements of the PLUR1BUS recall pipeline that are published with the repository. Every row names the protocol, the metric, the result and the decision that followed, including experiments that were not shipped. Read the "not comparable" notes of each section before putting two numbers side by side.

## How it is measured

- The harness lives in [bench/](../bench/) (see [bench/README.md](../bench/README.md), in German). It builds a store through the capture path, runs one recall per question in the production configuration, lets an answer model respond and has a second model judge the answer. Media measurements use `bench/media-bench.mjs`.
- Datasets are public: LOCOMO, LongMemEval, GroupMemBench and, for media, FLEURS, Lingua Libre, Wikimedia Commons and German Wikipedia.
- Bench runs use dedicated `BENCH_*` keys, throwaway stores and throwaway agents. They never use gateway keys or a production agent.
- Only aggregates are published (`bench/results/`). Per-question answers, stores and live data stay in a local bench workspace (not published).
- All numbers are single-author measurements with our own answer models and judges. They have not been reproduced independently.

## Offline memory integrity check

Run these commands from the repository root with the project's dependencies installed.

```sh
node bench/memory-integrity.mjs
node --test tests/bench-memory-integrity.test.js
```

The first command prints JSON and exits with code 1 on a regression. It creates temporary LanceDB and Neo stores, uses fixed synthetic records and computes binary word vectors locally. It needs no gateway, dataset, model or API key.

- **Retrieval.** Twelve questions each have one correct card among similar projects and properties. The report gives recall at ranks 1 and 3 and mean reciprocal rank over the first three hits, with misses scoring zero. Each of four additional questions requires both supporting cards in the top three. These scores test the retrieval code on this fixture. They cannot predict answer quality on LOCOMO or LongMemEval.
- **Visibility.** A second handle is already reading the table when each write starts. The benchmark measures `MemoryDB.store` and the time from its completion until `runRecallPipeline` returns the new ID in the top three. The latter includes the lookup and a 10 ms pause between retries. A miss after two seconds of polling fails the check and stays out of the latency percentiles. The 12 samples exclude document embedding and initialization. Timing varies with host load.
- **Isolation and review.** The same five requests exercise LanceDB and derived Neo patterns, changing the agent, workspace or user individually, and omitting the requester entirely. Both unexpected disclosures and missing authorized results fail. A critical record must become visible on confirmation and disappear on invalidation. A contradictory Neo revision must carry a review warning in the prompt and be ineligible for automation. Demotion must hide it while keeping the active alternative.

## Latest result per benchmark

| Benchmark | Latest result | Version, date | Section |
| --- | --- | --- | --- |
| LOCOMO, categories 1–4, all ten conversations (1,540 questions) | **89.35 % J-score** (Mem0) | 7.27.3, 2026-12-13 | [Full run](#locomo-full-run-on-7273-2026-12-13) |
| LongMemEval-S, full history (500 questions) | 93.6 % (91.4–95.6) | 7.21.11, 2026-12-01 | [Overall](#overall-measurements-locomo-longmemeval-groupmembench) |
| GroupMemBench, four domains (715 questions) | 63.7 % (60.3–67.2) | 7.21.11, 2026-12-01 | [Overall](#overall-measurements-locomo-longmemeval-groupmembench) |
| Reranker without group header, paired against production capture (711 questions) | +1.5 pp (0.0 to +3.0) | 7.21.11 replay, shipped in 7.21.16 | [Overall](#reranker-without-the-group-header-x3-2026-12-01) |
| Decision-model recall filter, offline removal rate at 0.7 (52 questions) | 8 of 1,560 documents (0.51 %), no gold card removed | 7.26.2, 2026-12-10 | [Recall filter](#recall-filter-quick-test-7262) |
| Media space, text to image / text to audio R@5 | 98.2 % / 96.0 % (single spoken words 87.4 %, below the 90 % gate; audio to text 75.5 %) | 7.27.0 (unreleased), 2026-12-12 | [Media](#media-space-measurement-mac-1212) |

LongMemEval-S and GroupMemBench retain their 7.21.11 results. Each used its own standard judge instructions. Only LOCOMO was rerun in full on 7.27.3.

## Overall measurements (LOCOMO, LongMemEval, GroupMemBench)

This section lists every overall measurement of the recall pipeline that was run with the harness in [bench/](../bench/), newest first, and says which numbers can be compared with which. Accuracy is the share of questions the LLM judge marked correct. Intervals are 95 % percentile bootstraps over questions unless stated otherwise. Raw per-question data is not published; the repository holds aggregates only (`bench/results/`). Anything marked "local bench workspace (not published)" was read from the maintainer's measurement workspace.

### Which numbers are comparable

For direct comparisons, match the question set, models, judge instructions, date handling and recall budget.

| Generation | Period | Question set | Answer / judge | Recall budget (prompt / pool) | Comparable with |
| --- | --- | --- | --- | --- | --- |
| A. Early runs | 2026-09-18 to 09-20 | LOCOMO, 10 conversations, categories 1–4 = 1,540 questions (1,986 with category 5); LongMemEval **oracle**, 500 questions | `gpt-5.6-luna` / `gpt-5.6-terra`, or DeepSeek (`deepseek-flash` / `deepseek-v4-pro`) | 12 or 15 or 30 | Only inside this generation. Dates not shifted. |
| B. Measurement state 7.20.x–7.21.1 | 2026-11-23 to 11-25 | LOCOMO conversations 44, 47, 50 only, categories 1–4 = 431 questions; LongMemEval oracle, **100** questions; dates shifted to 2026 | DeepSeek (`deepseek-flash` / `deepseek-v4-pro`) | 15 / 40, later 30 / 100 | Only inside this generation. Not with A (other model, other questions) and not with C. |
| C. Full run 7.21.11 | 2026-12-01 | LOCOMO **all ten** conversations, categories 1–4 = 1,540; LongMemEval-**S** (full history), 500; GroupMemBench, four domains, 715 | `gpt-6.2-sol` / `gpt-6.1-terra` (Codex) | 30 / 100, lexical arm on, `rerank-v5.0-fast` | Only inside this generation. |
| D. LOCOMO full run 7.27.3 | 2026-12-13 | All ten conversations, categories 1–4 = 1,540 | `gpt-6.2-sol` / `gpt-6.3-astra` (medium) | 30 / 100, lexical arm on, `rerank-v5.0-fast` | Same answers scored with Mem0 and strict LongMemEval instructions. |

- **LOCOMO 79.9 % (C) is not an improvement over 74.7 % (B).** The question set grew from 431 to 1,540, the answer model and judge changed, and the seven added conversations were never measured before. The same holds for LongMemEval: 93.6 % on the full-history S variant (C, 500 questions) is not comparable with 94 % on the oracle variant (B, 100 questions), nor with 83.8 % (A, oracle, 500 questions, other model).
- **LongMemEval oracle vs. S:** oracle contains only the evidence sessions; S contains the full history (about 115,000 tokens per question). Oracle numbers measure answering, S numbers also measure finding.
- **Category 5 of LOCOMO** (446 adversarial questions with a separate answer field) is not part of the headline numbers of any generation here (all use categories 1–4). Numbers that include it (marked "with cat. 5") must not be set beside the others.
- **GroupMemBench has no earlier overall run.** Its first full result is generation C. A single-domain pilot (Technology only, 213 questions, 7.21.8–7.21.9) exists and is not an overall measurement.
- **Published figures of other systems** use other dataset variants, exclusions, retrieval budgets, models and judges. These numbers give no basis for a ranking.
- **LOCOMO scoring changed between C and D.** The 79.9 % in C used the strict LongMemEval instructions. Comparing it directly with the Mem0 J-score in D would mix changes in scoring, date handling and plugin version.

### LOCOMO full run on 7.27.3 (2026-12-13)

PLUR1BUS 7.27.3 (`f19b8cd0`) scored **89.35 %** on the Mem0 J-score. This is the usual comparison metric for LOCOMO because it uses the same grading instructions as Mem0’s published evaluation. The judge scores each answer against the reference answer. The percentage is the share it accepts across all ten conversations, with each question counting once.

| Category | Questions | Mem0 J-score | Strict (LongMemEval) |
| --- | ---: | ---: | ---: |
| 1 | 282 | 90.43 % (255/282) | 61.70 % (174/282) |
| 2 | 321 | 86.29 % (277/321) | 80.06 % (257/321) |
| 3 | 96 | 58.33 % (56/96) | 41.67 % (40/96) |
| 4 | 841 | 93.70 % (788/841) | 89.42 % (752/841) |
| **Overall** | **1,540** | **89.35 % (1,376/1,540)** | **79.42 % (1,223/1,540)** |

**Retrieval and answers.** The harness captured all ten conversations afresh with `text-embedding-3-large` (3,072 dimensions). Each question triggered one recall with the lexical arm enabled (2,000 ms), `candidateTopK` 100, `rerank-v5.0-fast` and `topN` 30. The answer model `gpt-6.2-sol` received the production prompt and answered once per question.

**Judging.** For each answer, `gpt-6.3-astra` (medium reasoning effort) applied two prompts separately. The J-score uses the prompt verbatim from [`mem0ai/mem0@aae5989e`, `evaluation/metrics/llm_judge.py`](https://github.com/mem0ai/mem0/blob/aae5989e/evaluation/metrics/llm_judge.py). The strict column uses the LongMemEval multi-session instructions, which can reject qualified or partial answers. All 1,540 answers received both verdicts. The difference between columns measures the effect of the judge instructions on those same answers.

**Dates.** The harness set the reference time to 24 hours after the last shifted session with messages in each conversation. Recall used that time for `validAt`, and the rendered context and answer prompt used it for “now”. The harness also shifted four numeric reference years from 2022 to 2024. The [date and judge check](#date-handling-and-judge-check-2026-12-12) explains these corrections.

**Costs.** Cohere billed 7,338,291 reranker input tokens across 1,236 calls. OpenAI embeddings used 291,768 tokens across 1,601 calls. JEV handled 19 calls. The ledgers record usage only, with no price for answer or judge calls under the subscription. [Aggregate results](../bench/results/2026-12-13-locomo-full-727/summary.json)

**Historical comparison.** Run T on 7.21.11 (2026-12-01) scored 79.9 % (1,230/1,540) under the strict instructions. The corresponding 7.27.3 score was 79.42 % (1,223/1,540). The judge model and date handling also changed, so the seven-answer difference cannot be attributed to the plugin alone.

### Full run, 2026-12-01 (generation C)

PLUR1BUS 7.21.11 (commit `c5c0be1a`), full scope. One recall per question in the production configuration: embeddings `text-embedding-3-large` (3,072 dimensions), reranker `rerank-v5.0-fast`, lexical arm on (2,000 ms), top-n 30, candidate top-k 100, production rendering, LongMemEval-S with the full auto-recall policy. Answer model `gpt-6.2-sol`, judge `gpt-6.1-terra`. 20,000 bootstrap resamples over questions. Failed or unreadable slots count as 0. LOCOMO conversations were date-shifted with the rule of the earlier runs; no question was excluded except category 5.

| Date | Version | Protocol | Metric | Result | Decision |
| --- | --- | --- | --- | --- | --- |
| 2026-12-01 | 7.21.11 | LOCOMO, all ten conversations, categories 1–4, one answer per question | Strict LongMemEval accuracy, n = 1,540 | 79.9 % (77.9–81.9), 0 failed slots | Historical run T |
| 2026-12-01 | 7.21.11 | LongMemEval-S, full history, one answer per question | Accuracy, n = 500 | 93.6 % (91.4–95.6), 0 failed slots, 2 full-text timeouts | Baseline |
| 2026-12-01 | 7.21.11 | GroupMemBench, C2 (production capture with author and channel header), three answers per question | Accuracy, n = 715 | 63.7 % (60.3–67.2), 12 of 2,145 slots failed (count as 0) | Headline GroupMemBench figure |
| 2026-12-01 | 7.21.11 | GroupMemBench, C1 (earlier header-free capture), three answers per question | Accuracy, n = 715 | 64.7 % (61.3–68.1), 0 failed slots | Comparison only |
| 2026-12-01 | 7.21.11 | GroupMemBench, C2 minus C1, paired per question | Difference | −1.0 pp (−3.7 to +1.7) | C2 stays the headline; effect of the header on reranking tested in X3 |

By category or type (accuracy, n):

| Benchmark | Breakdown |
| --- | --- |
| LOCOMO | cat. 1 63.1 % (282) · cat. 2 79.4 % (321) · cat. 3 42.7 % (96) · cat. 4 89.9 % (841) |
| LongMemEval-S | knowledge update 97.4 % (78) · multi-session 86.5 % (133) · single-session assistant 96.4 % (56) · single-session preference 96.7 % (30) · single-session user 98.6 % (70) · temporal reasoning 94.0 % (133). The 30 abstention items score 90.0 %. |
| GroupMemBench C1 | abstention 68.8 % (109) · knowledge update 42.7 % (107) · multi-hop 71.4 % (182) · temporal 82.5 % (162) · term ambiguity 48.4 % (106) · implicit user 55.1 % (49) |
| GroupMemBench C2 | abstention 67.3 % (109) · knowledge update 34.0 % (107) · multi-hop 73.8 % (182) · temporal 76.7 % (162) · term ambiguity 50.3 % (106) · implicit user 69.4 % (49) |
| GroupMemBench by domain (C1 / C2) | Finance 65.6 / 63.2 % (214) · Healthcare 67.2 / 62.8 % (130) · Manufacturing 66.9 / 65.6 % (158) · Technology 60.7 / 63.4 % (213) |

The C2 − C1 difference hides two opposite effects: questions about a person gain (implicit user +14.3 pp, 5.4 to 23.8) and questions about a changed fact lose (knowledge update −8.7 pp, −15.9 to −1.9). Per-type and per-domain intervals are in `bench/results/2026-12-01-full-run/summary.json`.

Cost of the run (tokens, no prices): Cohere reranker input tokens 24,242,047 in total (LOCOMO 7,321,533; LongMemEval-S 6,078,965; GroupMemBench C2 7,697,350; GroupMemBench C1, new stores only, 3,144,199). Answer model: 6,319,712 input and 30,286 output tokens for LOCOMO, 2,428,642 input and 9,875 output tokens for LongMemEval-S. Judge: 208,202 input tokens for LOCOMO, 79,786 for LongMemEval-S.

### Reranker without the group header (X3), 2026-12-01

Offline replay of the 715 C2 questions with the stored recall of the full run (7.21.11 pipeline); the reranker receives the memory text without the header generated from the row metadata, while storage, full-text search, embedding and display keep it. Four Finance questions with an answer-model HTTP 400 in C2 are left out of the paired comparison, so the comparison covers 711 questions. Three answers per question, paired bootstrap over questions, 50,000 resamples. The acceptance rule was set in advance: overall difference to C2 above 0; on new questions no type with an upper bound below 0; implicit user at most 5 pp below C2.

| Date | Version | Protocol | Metric | Result | Decision |
| --- | --- | --- | --- | --- | --- |
| 2026-12-01 | 7.21.11 replay | Reranker body without header (`r-body`) vs. C2, 711 questions | Paired difference, all questions | +1.5 pp (0.0 to +3.0); 65.6 % vs. 64.1 % | Rule met; shipped as `reranker.groupHeader: "strip"` (default) in 7.21.16 |
| 2026-12-01 | 7.21.11 replay | same, knowledge update (106) | Paired difference | +5.7 pp (+1.3 to +10.4) | — |
| 2026-12-01 | 7.21.11 replay | same, implicit user (49) | Paired difference | −2.7 pp (−8.8 to +2.0) | Within the 5 pp allowance |
| 2026-12-01 | 7.21.11 replay | same, 495 questions not used in the earlier 216-question trial | Paired difference | +0.6 pp (−1.2 to +2.4) | Every type's upper bound at least 0 |
| 2026-12-01 | 7.21.11 replay | `r-body` vs. C1 (header-free capture), 711 questions | Paired difference | +0.8 pp (−1.7 to +3.3) | — |

By domain, `r-body` minus C2: Finance +2.5 pp (210 questions, −0.3 to +5.6), Healthcare +0.3 pp (130, −2.6 to +2.8), Manufacturing +2.1 pp (158, −1.7 to +5.9), Technology +0.8 pp (213, −1.7 to +3.3). Every domain interval includes 0, and the pooled lower bound is exactly 0.0. The result has not been reproduced independently and is one run with one answer model.

### Measurement state 7.20.x–7.21.1 (generation B)

DeepSeek answer model and judge, LOCOMO conversations 44/47/50 and LongMemEval oracle (100 questions) with dates shifted into 2026 so that no multi-year decay acts. Stores were built through the capture path with the split of long messages. All numbers are accuracy. These runs are small and noisy: the answer model alone moves results by up to about 2 pp between identical recalls.

| Date | Version | Protocol | Metric | Result | Decision |
| --- | --- | --- | --- | --- | --- |
| 2026-11-23 | 7.20.3 → 7.20.4 → 7.20.5 | LongMemEval oracle, 100 questions, split capture | Accuracy | 83 → 86 → 89 % (90 % unsplit) | — |
| 2026-11-23 | 7.20.5 | LOCOMO 44/47/50, category 1 (82), answer "as short as possible" vs. "name all points, count across all memories" | Accuracy | 47.6 % vs. 58.5 % | Harness answer prompt asks for all list items from then on |
| 2026-11-23 | 7.20.6 | LOCOMO 44/47/50, categories 1–4 (431), 15 / 40, three repetitions, full vs. production rendering | Accuracy (range) | 72.2 % (71.0–73.3) vs. 71.2 % (70.5–71.9); without the 22 questions on the exclusion list at the time (doubtful gold answers, date-shift artefacts) 75.8 / 74.7 % | Baseline of generation B |
| 2026-11-23 | 7.20.6 + time rule (development branch) | LOCOMO categories 1+2 (172), production rendering, with vs. without relative-time sentence, paired | Difference | +3.0 pp (+0.6 to +5.6) for the anchor-only sentence (+2.3, −0.8 to +5.4, with an extra "include the year" sentence) | Anchor-only sentence shipped in 7.20.7 |
| 2026-11-24 | 7.20.8 | LOCOMO category 1 (82), Sonnet answer, width 30 / 100 vs. 15 / 40 | Accuracy | 67.7 % vs. 58.5 %; +9.1 pp (+3.7 to +15.9) | — (30 / 100 is used in the 7.21.1 runs) |
| 2026-11-24 | 7.20.8 | LOCOMO categories 1–4, `gpt-5.6-terra` answer, DeepSeek judge, width 30 / 100 vs. 15 / 40 | Accuracy, all cells pooled | 58.7 % vs. 57.0 %; +1.7 pp | Not a reliable gain on its own; this answer model resolves relative time words poorly (category 2: 37–39 %) |
| 2026-11-25 | 7.21.1 | LOCOMO (431) / LongMemEval oracle (100), 30 / 100, `rerank-v3.5`, no auto-recall rules | Accuracy | 75.9 % / 90 % | — |
| 2026-11-25 | 7.21.1 | same, `rerank-v3.5`, rules of 7.20.10 | Accuracy | 76.3 % / 90 % | — |
| 2026-11-25 | 7.21.1 | same, `rerank-v3.5`, rules of 7.21.1 | Accuracy | 74.2 % / 91 % | LOCOMO differences up to 2.1 pp are answer-model noise (identical recall lists in 431 of 431 cases) |
| 2026-11-25 | 7.21.1 | same, `rerank-v5.0-fast`, rules of 7.21.1 | Accuracy | 74.7 % / 94 % | `rerank-v5.0-fast` vs. `rerank-v3.5`: LOCOMO +0.5 pp (−2.6 to +3.5), LongMemEval +3 pp (−1 to +8), neither significant; v5.0-fast becomes the default since it is not worse |

Evidence hit (a gold evidence turn is in the top 30): LOCOMO 414 of 429 (`rerank-v3.5`) and 418 of 429 (`rerank-v5.0-fast`), LongMemEval 100 of 100. The full run cost 3,664,965 reranker input tokens (`rerank-v5.0-fast` bills per input token, not per search).

### Early runs, September 2026 (generation A)

LOCOMO with 1,540 questions of categories 1–4 and LongMemEval oracle with 500 questions, results recomputed from the committed files `bench/results/*.jsonl`. **All runs of this generation except the last row measured a weaker pipeline than production**: the harness capped the candidates before reranking (`deferFinalCap` missing), so the reranker could not promote lower-ranked rows. See [findings/2026-09-20-harness-defer-final-cap.md](../bench/findings/2026-09-20-harness-defer-final-cap.md). The first four rows are therefore too low and must not be read as an earlier live state.

| Date | Version | Protocol | Metric | Result | Decision |
| --- | --- | --- | --- | --- | --- |
| 2026-09-18 | 7.12.62 | LOCOMO cat. 1–4, `gpt-5.6-luna` / `gpt-5.6-terra`, top-n 12, cap before rerank | Accuracy; evidence hit | 51.9 %; 65.6 % (49.9 % with cat. 5) | Superseded (harness flaw) |
| 2026-09-18 | 7.12.62 | LongMemEval oracle, 500, same models | Accuracy | 83.8 % (knowledge update 87.2, multi-session 78.9, single-session assistant 96.4, preference 90.0, user 95.7, temporal 73.7) | Superseded; evidence hit is 100 % in oracle |
| September 2026, date not recorded | 7.12.66 | LOCOMO cat. 1–4, DeepSeek, top-n 12, cap before rerank | Accuracy; evidence hit | 46.7 %; 67.8 % | Superseded |
| By 2026-09-20 | 7.12.x (not recorded) | LOCOMO cat. 1–4, DeepSeek, top-n 30, cap before rerank | Accuracy; evidence hit | 51.9 %; 75.6 % | Superseded; more slots partly masked the flaw |
| By 2026-09-20 | 7.12.x (not recorded) | LOCOMO cat. 1–4, DeepSeek, top-n 15, cap after rerank (as production) | Accuracy; evidence hit | 60.9 %; 91.1 % (cat. 1 45.0, cat. 2 59.2, cat. 3 21.9, cat. 4 71.3) | First run that matches production; the jump comes only from moving the cap behind reranking |

Not in the repository: the very first baseline (7.12.61, `gpt-4o-mini` answer, `gpt-4o` judge) reported LOCOMO 55.6 % with category 5 (1,986 questions; 54.5 % on the answerable categories) and LongMemEval oracle 73.2 % (500). It used a weaker answer model and the same capped pipeline, and is not comparable with any row above (source: local bench workspace, not published).

## Retrieval experiments on GroupMemBench and LOCOMO, November–December 2026

This section lists every retrieval experiment run between 27 November and 2 December 2026 that used GroupMemBench (GMB) as the main yardstick, with its hypothesis, decision rule, result and decision. It includes the experiments that were not shipped. The harness for the LOCOMO and LongMemEval runs is in [bench/](../bench/). The GroupMemBench tooling, stores and per-question answer files stay in a local bench workspace (not published). Aggregates are in `bench/results/groupmembench-2026-11/`.

Conventions:

- Answers come from `gpt-6.2-sol`, the judge is `gpt-6.1-terra`, both through the Codex subscription. The reranker is `rerank-v5.0-fast`; embeddings are `text-embedding-3-large`. Cohere cost is the sum of billed reranker input tokens. Answer and judge cost is not tracked per token (subscription).
- pp = percentage points. Intervals are 95 % bootstrap intervals over questions unless stated. "Sign test" means the exact two-sided sign test over discordant questions.
- The version column reads "measured on / shipped as". "Branch" means a development branch based on that release.
- All runs are single-author measurements with our own answer model and judge. They have not been reproduced independently.

### Not comparable

Do not put numbers from different rows side by side unless the protocol matches.

- Question sets differ: Technology only (213 questions), all four domains (715), the gated subset (33), the held-out panel (120), the clean knowledge-update subset (56), LOCOMO categories 1–4 (431 in the arms study, 300 in the cross-check, 1,540 in the full run).
- Repetitions differ (×1, ×3, ×5 answers per question). Differences below about 3 pp on ×3 and ×5 runs on 33–120 questions are within noise (paired noise SD roughly 2.5–2.9 pp on the 33-question set).
- Answer extraction changed on 30 November. Before the fix only the last "Final:" line reached the judge; afterwards the whole final text. Runs before and after the fix must not be compared. Only the "repaired" rows below use the full text.
- "Passage list" (reference format: ranked messages with a metadata header) and "production block" (the `<relevant-memories>` block an agent receives) are different inputs. The k30 passage list scores 52.6 % (×1); the production block of the same recall scores 54.5 % (×1) and 52.6 % again in the ×3 re-run used for the lexical-arm decision. These are three different measurements.
- Technology was used for development and calibration. Gains there did not carry over to the held-out domains. Only the held-out rows count as confirmation.
- The GroupMemBench paper uses a different answer model and judge; its absolute numbers are not comparable with ours.
- The "gold ceiling" (91.8 %) is for 56 clean knowledge-update questions on the held-out panel when only the gold evidence is shown. It is not a benchmark-wide ceiling.
- The [7.21.11 full-run figures](#full-run-2026-12-01-generation-c) use the complete protocol on all questions; the LOCOMO subset here (431 questions, own store) scores 81.0 % in the 29 Nov lexical-arm comparison (7.21.8, lexical arm off; 81.4 % with the arm on). The full run used the lexical arm, rerank-v5.0-fast and 7.21.11 capture, so the settings differ and the two figures must not be compared with 79.9 %.

### 1. Baseline and retrieval arms on LOCOMO (27–29 November)

| Date | Version (measured on / shipped as) | Protocol | Metric | Result | Decision |
| --- | --- | --- | --- | --- | --- |
| 28 Nov | 7.21.8 / – | Tooling pilot, 6 multi-hop questions, 400-message store | Tool check only | 2/6 BM25, 0/6 PLUR1BUS because the store held 1.3 % of the messages | No result. Confirmed that the harness reproduces the reference prompts and parsing |
| 28–29 Nov | 7.21.8 / – | GMB Technology, 213 questions, ×1, passage list at k10 and k30 plus production block | Accuracy | PLUR1BUS k10 54.9 %; BM25 k10 49.3 % (36/24, p 0.155); dense k10 39.4 % (40/7, p < 0.001); k30: PLUR1BUS 52.6 %, BM25 54.0 %, dense 49.8 %; production block 54.5 % (vs BM25 k30 +0.5 pp, 29/28, p 1.0) | Baseline. At k30 PLUR1BUS is level with BM25, weakest on knowledge update (28–42 %) and term ambiguity. Led to the lexical arm. Cohere 2.61 M tokens, about 5.65 M embedding tokens, 11,036 capture-decision calls |
| 27 Nov | 7.21.8 branch (stages 0–3 first computed on 7.21.6 plus switches) / not shipped | LOCOMO cat. 1–4, 431 questions, 200 vector candidates instead of 100 (C1), top-30 | Pre-registered rule B.8: cat. 1 questions with all evidence in the prompt, net ≥ +5 with McNemar p ≤ 0.05, and evidence turns ≥ +8 | Net +1 (3 gained, 2 lost, p 1.0); evidence turns 193 → 195. Pool coverage rose 63 → 74 but the reranker placed the new evidence mostly below rank 30 | Not shipped. Cohere 5.91 M tokens |
| 27 Nov | same | C1 with top-n 45, answers, cat. 1+2 ×3 | B.8 answer rule: ≥ +3 pp with interval above 0 or p ≤ 0.05; guard cat. 1–4 ≥ −1 pp | Cat. 1+2 71.5 → 72.1 % (+0.6 pp, −1.7 to +3.1, 6/8, p 0.79); cat. 1–4 81.0 → 82.6 % (+1.6 pp, −0.0 to +3.4); 42 % more answer input tokens | Not shipped |
| 27 Nov | same | Event dates from an LLM pass (gpt-6.1-terra) rendered into the prompt (V3a), then with a rolling "last week" reading (stage 6) | Date gate: ≥ 80 % strict hits on 55 questions, ≤ 10 % wrong; then B.8 answer rule | Gate 41/55 (74.5 %), 0/43 wrong; with the rolling reading 44/55 (80.0 %). Answers cat. 1+2: −0.2 pp (−2.1 to +1.9, p 0.61); rolling reading +0.8 pp (−1.6 to +3.3, 8/7, p 1.0), cat. 1–4 +1.0 pp (−0.6 to +2.7) | Not shipped (neutral). The session date already in the block lets the model compute relative dates itself |
| 27 Nov | same | Time and entity arms (V2, V3c), offline coverage | Cat. 1 questions with all evidence in the pool | 62 vs 63 for plain vector search at 100 slots; at 200 candidates 74 for plain vector search and for the arm variants alike | No arm qualified for a Cohere run |
| 29 Nov | 7.21.8 branch / **7.21.9** | Full-text (BM25) arm `recall.lexicalArm`, GMB Technology production block ×3, same time window for base and variant; LOCOMO cat. 1–4 as guard | Pre-registered: GMB paired ≥ +3 pp with interval above 0 or p ≤ 0.05; abstention not worse; LOCOMO ≥ −1 pp | GMB 52.6 → 60.3 % (+7.7 pp, +3.1 to +12.5, 33/12, p 0.002); temporal +24.3 pp (+11.7 to +38.7); abstention +11.9 pp (+2.4 to +22.6); user_implicit −4.8 pp (0/2). LOCOMO cat. 1–4 81.0 → 81.4 % (+0.4 pp, −1.1 to +1.9, 10/10). Information only, ×1: k10 54.9 → 64.3 % (22/2), k30 52.6 → 61.5 % (25/6) | Rule met. Shipped, default off (`recall.lexicalArm.mode`), enabled in the author's deployment with a 2 s deadline. Cohere 0.63 M tokens |

### 2. Knowledge-change experiments (29 November – 2 December)

Knowledge-update questions are the weakest type (34–43 % in every run). The experiments below tried to raise them. None was shipped.

| Date | Version | Protocol | Metric | Result | Decision |
| --- | --- | --- | --- | --- | --- |
| 29 Nov | 7.21.10 branch / not shipped | Revision arm `recall.revisionArm`: for present-tense questions, scan for change wording and add the best "changed" messages. 33 gated Technology questions ×3 | Pre-registered: Δ ≥ +10 pp and (interval above 0 or p ≤ 0.05); abstention not worse; LOCOMO ≥ −1 pp | Top-k 20: 38.4 → 45.5 % (+7.1 pp, +1.0 to +14.1, 5/0, p 0.063); top-k 10 −1.0 pp (−5.1 to +2.0); marking revisions in the block ±0 (−7.1 to +7.1). LOCOMO byte-identical (2/431 gated). Offline: change message in the pool 23 → 25 / 29 / 30 of 36 | Rule not met, not shipped. The +7.1 pp is mostly one question. The comparison tool prints its own +3 pp rule ("met"); that is not the pre-registered rule. Cohere 0.07 M tokens. Production scan p50 1.0–1.6 s on two production stores, so the arm would have been late under a 2 s deadline |
| 30 Nov | 7.21.10 / not shipped | Experiments 1/2 on Technology, 33 gated questions ×5: full text for change rows, a "current state" line, a linked predecessor (A2, B1, B2, B1-base) | Pre-registered per variant (target questions ≥ 3/5, gain over control ≥ +3 pp, no guard question loses its majority); goal ≥ +10 pp over base | Measured with the last-line extraction: base 38.8 %, control 43.0, A2 46.1, B1 44.8, B2 53.3, B1-base 40.0 (B2 − base +14.5 pp, 0.0 to +29.7, p 0.049) | No variant passed (guard-question losses). The extraction error then invalidated the comparison |
| 30 Nov | same | Same arms re-run after the repair (full final text), plus B3 (verified link plus full text, no state line), B3 + CSv2 (revised state line) | Diagnosis only (Technology is calibration) | Base 43.0 %, control 46.1, A2 55.8, B2 75.2, B3 60.6, B3 without revision arm 58.2, B3 + CSv2 77.6. B3 − base +17.6 pp (+5.5 to +30.9) | Decision moved to held-out domains |
| 30 Nov | 7.21.10 / not shipped | Round 2: 120 held-out questions (Finance, Healthcare, Manufacturing; 56 clean knowledge-update, 64 guards) ×5 | Pre-registered (`ku-prereg-v2`): B3 − control ≥ +5 pp with interval above 0, clean subset ≥ +5 pp, ≥ 3 robust gains in ≥ 2 domains, then ≥ +10 pp over base | Base 56.2 %, control 54.0, B3 53.8, B3 without revision arm 56.7, B3 + CSv2 58.0. B3 − base −2.3 pp (−6.5 to +1.7); B3 − control −0.2 pp (−3.0 to +2.7); clean subset B3 − base −2.9 pp (−10.4 to +4.3); B3 + CSv2 − B3 +4.2 pp (−0.2 to +8.8) | Not admitted. The Technology gains (+34.6 pp for B3 + CSv2) were calibration and did not transfer. Revision arm dropped. LLM change detection (recall 98.3 %, precision 53.8 %, English annotations) stays a candidate source only |
| 30 Nov | same | Breadth and chronology (wide ≈ 42 records instead of 30, chronological order) on the 120 panel ×5 | Pre-registered: best arm < +5 pp → pause | Wide −0.3 pp (−2.8 to +2.2); chronological −1.2 (−3.7 to +1.3); both −2.3 (−5.2 to +0.3) | Paused |
| 30 Nov | same | Gold ceiling: 56 clean knowledge-update questions, show only the gold evidence | Pre-registered: ≥ +10 pp means room for better context | Base 47.5 %, base plus gold 72.5 %, gold only 91.8 %; gold-only − base +44.3 pp (+31.4 to +57.1). The changing message was in the block for 32 of 56 questions and in the 100-candidate pool for 35 | Room exists; finding the right message is the bottleneck, not reading it |
| 30 Nov | 7.21.10 / not shipped | Context index (channel, phase and speaker prepended to the indexed text) on the 120 panel ×5 | Pre-registered: clean subset ≥ +10 pp with interval above 0, guards ≥ −2 pp | Clean +1.1 pp (−9.3 to +11.4); panel +4.8 (−2.2 to +11.8); implicit-user questions +22.0 (+1.0 to +43.0, n = 20) | Rule not met. Cohere 3.86 M tokens |
| 30 Nov | same | Full text for all or the top 10 records, with and without context index; Technology 36 knowledge-update confirmation | Pre-registered R1/R2: ≥ +10 pp with interval above 0 | Full text alone +0.6 pp (−5.6 to +6.1); context + full text, top 10: +5.6 (−6.1 to +17.2). Panel (descriptive): clean +10.0 (0.0 to +20.4), all +7.2 (+0.8 to +13.8) | Not confirmed |
| 30 Nov | same | Thread follow-up (add messages from the same channel and phase), then with LLM change tags | Gate: ≥ +15 pp coverage on Technology | Regex tags put top-3 full coverage down from 16/36 to 5/36; with LLM tags 17/36 vs 16/36 (+2.8 pp) on the base pool, 25/36 vs 20/36 (+13.9 pp) on the context pool | Stopped (coverage below +15 pp) |
| 30 Nov – 1 Dec | same | Re-search by the answering model (`memory_search`, up to 4 calls) | Pre-registered: ≥ +10 pp, Technology gate ≥ +15 pp find rate | No valid analysis in the archive (analysis script aborted) | Stopped; no result claimed |
| 30 Nov – 1 Dec | 7.21.10 / not shipped | Cross-check of the context index on LOCOMO (300 questions) and LongMemEval-S (final 100) ×1 | Pre-registered: ≥ −2.0 pp on both, no category with n ≥ 40 below −6 pp | LOCOMO: context + full text −1.7 pp (−3.7 to 0.0), context only −2.0 (−4.0 to 0.0). LongMemEval: ±0.0 (−5.0 to +5.0) and −3.0 (−7.0 to 0.0). An earlier readout with only 41 LongMemEval questions had read as harmful | "No harm" by the formal rule, direction negative. Not shipped. Cohere 4.49 M tokens |

### 3. Group speaker header and its follow-ups (1–2 December)

| Date | Version | Protocol | Metric | Result | Decision |
| --- | --- | --- | --- | --- | --- |
| 1 Dec | 7.21.11 / 7.21.11 | Full run, all benchmarks (see the overall section above): header-less ingest (C1) vs production ingest with speaker and group header (C2), GMB 715 questions ×3 | Paired C2 − C1 | −1.0 pp (−3.7 to +1.7). Implicit-user 55.1 → 69.4 %, knowledge update 42.7 → 34.0 % | Header shipped in 7.21.11. Cohere 24.2 M tokens (full run) |
| 1 Dec | 7.21.11 | Split the header effect into search and reading (C1, C2, header only in search, header only in display), 498 held-out questions ×3 | Paired shares | Knowledge update: search −9.5 pp (−16.9 to −2.6), reading −2.9 (−6.7 to +0.7). Implicit-user: search +19.0 (+4.0 to +36.5). Reading overall −2.0 (−3.4 to −0.6) | The reranker text with header is the lever |
| 1 Dec | 7.21.11 / see next row | Reranker sees the body without the header ("r-body") or only "speaker: body", 216 questions ×3 | Pre-registered: knowledge update vs C1 ≥ −3 pp with interval including 0; implicit-user vs C1 ≥ +10 pp | r-body: knowledge update vs C2 +7.1 (+1.4 to +13.8), vs C1 −5.2 (−13.3 to +2.4); implicit-user +19.0 vs C1. r-speaker weaker | Rule missed on the knowledge-update bound. Extended to all questions. Cohere 3.80 M tokens |
| 1 Dec | 7.21.11 / **7.21.16** | r-body on all 711 comparable questions ×3 | Pre-registered: overall > 0 vs C2; no type's upper bound below 0 on new questions; implicit-user loss ≤ 5 pp | Overall +1.5 pp (0.0 to +3.0); knowledge update +5.7 (+1.3 to +10.4); implicit-user −2.7 (−8.8 to +2.0); new questions +0.6 (−1.2 to +2.4) | Rule met. Shipped as `reranker.groupHeader` (default `strip`, `keep` restores the old behaviour). Cohere 5.03 M tokens |
| 1 Dec | 7.21.11 / not shipped | Score-adaptive block truncation (top-15 records, −46 % characters), same questions as the full run | Pre-registered: no dataset loses > 1.0 pp, one gains ≥ +2.0 pp with interval above 0, block −30 % | GMB +0.2 pp (−1.3 to +1.7); LOCOMO −1.9 (−2.9 to −0.9); LongMemEval −1.4 (−3.0 to 0.0) | No gain; stay at 30 records |
| 1 Dec | 7.21.11 / not shipped | Expand after retrieval (full gold message, neighbours, thread) | Pre-registered: ≥ +3.0 pp with interval above 0, abstention loss ≤ 3 pp | Coverage of target messages with an oracle full text: Technology 22/23 vs 5/23; answers Technology +3.0 pp (−3.7 to +9.6), confirmation domains +1.3 (−2.0 to +4.9); neighbours −0.7 / −1.0; thread ±0 (no thread ids in the stores) | Stopped, not built |
| 2 Dec | 7.21.11 / not shipped | Extra search keys (facts, dates): stage 0 coverage check | Pre-registered: continue only if > 10 % of questions lack evidence in the top 100 | Evidence missing for 58/715 GMB questions (8.1 %), 1/500 LongMemEval | Stopped. Candidate coverage is not the bottleneck |
| 2 Dec | 7.21.11 / not shipped | Short-form index, offline bound | Upper bound of evidence coverage | Technology +5.4 pp (2/37 questions), Finance +1.6, Healthcare 0, Manufacturing +4.5, LOCOMO +0.7 | Full run (12,068 condensing calls for Technology alone) not started |
| 2 Dec | 7.21.11 / not shipped | `rerank-v5.0-pro` and `relevant_spans` excerpts vs r-body, Technology 213 questions ×3 | Pre-registered: ≥ +3.0 pp with interval above 0 and no type with upper bound below 0 | Pro −0.3 pp (−3.1 to +2.5); spans −1.6 (−3.4 to +0.3); spans, long −1.9 (−3.9 to 0.0). Spans did not change any ranking | No candidate. Cohere 5.01 M tokens |
| 2 Dec | 7.21.11 / not shipped | Short forms (4 length levels, ×1, ×1.5, ×2) and the Jev decision model choosing which hits get full text | Information; loss = evidence no longer answerable | Share still answerable (all domains, targets 320/160/80/40 characters): 94.7 / 80.8 / 48.9 / 24.7 %; with ×1.5: 95.4 / 89.2 / 60.9 / 29.7 %; ×2: 95.7 / 93.0 / 77.7 / 49.9 %. At least one gold hit in the top 3: reranker 78.1 %, Jev 72.8 % (−5.4 pp, −9.1 to −1.9); top 8 −3.7 (−6.6 to −0.8) | Reranker stays the selector. Jev ledger (cumulative copies): about 15.5 M input tokens, 5,546 successful calls |

Total reranker tokens for all paid runs above: about 57 M. Per-run figures are in `bench/results/groupmembench-2026-11/cohere-token-ledgers.json`. The decision data of the lexical-arm run and its LOCOMO guard comparison are in `lexical-arm-decision.json` and `lexical-arm-locomo-comparison.json` in the same folder.

## Failure analyses, live benchmark and side experiments (Nov–Dec 2026)

Everything below was measured on the local bench workspace (not published) unless a row says otherwise. Only aggregates are published; per-question files stay local. Public datasets: LOCOMO, GroupMemBench (GMB), LongMemEval.

### What is NOT comparable

- Rows from different protocols, answer models, juries, question sets or plugin versions must not be compared with each other. The "protocol" column states what was run.
- The live row (gateway agent) and the harness rows (recall pipeline plus a separate answer model) use different answer models. Their difference is not a plugin effect.
- GMB and LOCOMO scores use different judging rules: GMB counts a question as wrong when at least two of three judge verdicts are wrong; LOCOMO has one answer per question.
- The Jina v5 Nano lab test measures agreement with a reference embedding on one operator's real recall queries. It is not a retrieval benchmark and its numbers do not transfer to other corpora.
- The reminder tests have 11 real requests among 1,231 messages. Treat them as feasibility checks, not accuracy estimates.
- The failure analysis and R9/R11 explain where answers are lost. They are not score tables.

### LOCOMO failure analysis (categories 1-4)

The full (German) report is `bench/results/failure-analysis-2611/failure-analysis-2611.md`.

| Date | Version | Protocol | Metric | Result | Decision |
|---|---|---|---|---|---|
| 2026-11-23 | 7.20.6 measurement line (see [bench/README.md](../bench/README.md)) | 431 questions (3 conversations), 16 result files, answer model deepseek-flash, judge deepseek-v4-pro, recall re-run with bench keys | Share of points lost by "hard" questions (correct in under half of runs) | 111 hard questions, 20 excluded as gold errors or year-shift artefacts, 91 remaining cost 20.0 pp of the 27.8 pp total error | Targets: time-rule (7.20.7), time-filter fix (7.20.8) |
| 2026-11-23 | same | 91 hard questions, stage of evidence loss | Questions per stage | all evidence in prompt but wrong answer: 44; at least one evidence not in the 40 vector candidates: 37; evidence pushed behind rank 15 by the reranker (rank 16-35): 10; evidence missing from store: 0 | Store and capture lose nothing; loss is split about half search, half answer |
| 2026-11-23 | same | Collection questions, by number of evidence items | Evidence lost in vector search / all evidence in prompt | 1 item (313 q): 5 % / 93 %; 2 (65 q): 15 % / 62 %; 3 (29 q): 22 % / 31 %; 4+ (22 q): 35 % / 18 % | Hybrid search, second search hop, graph and a fact layer gave no gain on these questions |
| 2026-11-23 | same | Evidence spoken by the other speaker | Lost in vector search | 10 of 19 (53 %) vs 63 of 544 (12 %) | Noted; small sample |
| 2026-11-23 | same | Hard temporal filter in recall, 69 questions where it triggers | Evidence items in prompt without the filter | 71 vs 68 of 82 | Filter judged a defect; max +0.7 pp on LOCOMO; fixed in 7.20.8 |

Largest loss patterns (pp of the 27.8 pp): incomplete lists 5.0, date or duration must be computed 3.8, inference 2.6, strict judge or doubtful gold 2.3. Caveat: answers came from a small model, so the time and inference patterns may be smaller with stronger models. The pp values are per main cause and do not add up.

### Where retrieval fails (R9) and two pre-tests (R11)

Stage counts per domain are in `bench/results/failure-analysis-2611/r9-r11-stages.tsv`.

| Date | Version | Protocol | Metric | Result | Decision |
|---|---|---|---|---|---|
| 2026-12-04 | Replay of frozen 7.21.11 artefacts (GMB: X3 r-body set; LOCOMO: frozen at 7.21.11), reranker input as in 7.21.22 | Full-text arm on, 2 s deadline, rerank-v5.0-fast, 30/100, production block; 4 GMB domains (711 questions with three verdicts) + LOCOMO cat 1-4 (1,540 answers) | Wrong questions | GMB: 243 wrong of 711 questions; LOCOMO: 310 of 1,540 (79.9 % correct) | Analysis only |
| 2026-12-04 | same | Stage of loss per wrong question (GMB and LOCOMO, 553 of 2,251) | S1 before reranker / S2 after reranker / S3 read error / S4 answer only partly correct (LOCOMO) / S5 gold doubtful / open | 103 / 35 / 238 / 71 / 35 / 71 | Gap is retrieval and reading, not store; larger pool alone does not resolve it |
| 2026-12-04 | same | GMB S1 cases (79), anchor words missing in stored text | Count | 61 of 79 lack a phase or topic word named in the question in the stored evidence text (phase 39, topic 35; channel, speaker and time are stored in the metadata) | Metadata match is a hint, not a proven cause |
| 2026-12-04 | same | Pre-test 1: source check before commitment (20 errors, 40 correct) | Clear hits / false alarms | 6/20 (needed at least 12) / 0/40 (allowed up to 2) | Not passed; not built |
| 2026-12-04 | same | Pre-test 2: resolve relative time on visible records (24 errors, 40 correct) | Clear repairs / wrong conversions | 1/24 (needed at least 8) / 0/40 (allowed up to 1) | Not passed; not built |
| 2026-12-04 | same | Channel-match probe (offline, 0 USD) | S1 reach | at most 2/61 (3.3 %, at most +0.28 pp over 711 GMB questions); probe added 1 of 2 evidence items to the pool | Paired rerank/answer test not run |

Tried earlier without a kept gain (measured against their own baselines, not comparable with each other): context index (+7.17 pp on a 120-question dev panel, not confirmed on 36 Technology knowledge-update questions, -1.67 pp on 300 LOCOMO, 0 pp on 100 LongMemEval); top-15 instead of 30 (-1.88 pp on 1,540 LOCOMO); wider pool / time order (-0.33 / -1.17 pp on 120). One change was kept: removing the header text before reranking, +1.5 pp on 711 GMB questions (+5.7 pp on 106 knowledge-update questions), now default.

### Live benchmark through the gateway (LOCOMO)

Aggregates: `bench/results/live-2026-11-23/aggregate.json`.

| Date | Version | Protocol | Metric | Result | Decision |
|---|---|---|---|---|---|
| 2026-11-23 | 7.20.2 | Dedicated bench agent in a running gateway, LOCOMO cat 1-4, 3 conversations, 362 questions, bare question, one fresh session per question, answer model Sonnet 5.5, judge deepseek-v4-pro, run 1 (INVALID, see below) | Accuracy | 26.5 % (96/362) | Discarded |
| 2026-11-23 | 7.20.2 | Same, run 2 (valid) | Accuracy | 71.0 % (257/362); cat 1: 46.6 %, cat 2: 74.4 %, cat 3: 50.0 %, cat 4: 80.3 %; recall ran in 361 of 362 turns; median 12.6 s per question | Reference for live behaviour |
| 2026-11-23 | 7.20.2 | Recall harness on the same questions, DeepSeek flash answers, top-15 | Accuracy | 67.7 % (245/362); 71.0 % live vs 67.7 % harness; correct only live: 30, only harness: 18 | Not comparable: different answer model |

Run 1 was invalid because the runner sent an answer template with each question; capture wrote it back and the near-identical lines won every recall. Rules for live runs: bare question, format rule in the agent's instructions, delete lines written by capture after each question, empty Neo state first, concurrency 1, measure only after the post-restart embedding timeout window.

### Jina v5 Nano embedding lab test

| Date | Version | Protocol | Metric | Result (Nano vs jina-v3) | Decision |
|---|---|---|---|---|---|
| 2026-09-05 | 7.11.0 | 72 real recall queries, pool of real memory cards, reference = OpenAI text-embedding-3-large vectors, 512-token cap | hit@1 / hit@5 | 48.6 % / 70.8 % vs 47.2 % / 73.6 % | On par |
| 2026-09-05 | 7.11.0 | same | Median margin top-1 vs noise band (ranks 11-50) | 0.242 vs 0.153 | Nano separates better |
| 2026-09-05 | 7.11.0 | same | Load time; card in batch; RSS after load | 5.1 s vs 14.1 s; 478 ms vs 1,556 ms; 444 MB vs 1,120 MB | Nano cheaper |
| 2026-09-05 | 7.11.0 | Without a token cap | Memory | v3 reached 41 GB and was killed; Nano +30 GB on the longest batch | Fix in 7.11.1: `embedding.local.maxTokens` default 512 |

Decision (7.12.0): Nano is the install default (licence CC BY-NC 4.0, non-interactive install needs an explicit acceptance); existing users get a migration recommendation, no automatic switch. The lab test used one operator's data; only these aggregates are published.

### Reminder detection and decision models

| Date | Version | Protocol | Metric | Result | Decision |
|---|---|---|---|---|---|
| 2026-12-03 | 7.21.21 | 1,231 captured direct messages, 11 hand-labelled real requests | Requests found | Old parser 1/11; two-stage JEV decision model: 3 direct with correct time + 8 as "uncertain" (asked back) = 11/11, 0 false reminders, 18 questions in about 3.7 months | JEV as decider; no regex pre-filter (it lost 3 of 11) |
| 2026-12-04 | 7.21.21 / 7.21.22 | Sample of 53 messages (11 requests), local models on CPU | direct / asked back / missed | JEV 6 / 5 / 0 (1 unnecessary question); d1-2B Q4_K_M 5 / 6 / 0 (2 unnecessary, one wrong time), about 11 s + 20 s per message; Kev-4B Q4_K_M 0 / 10 / 1, 53 s + 114 s per message | d1-2B and Kev-4B offered as optional local models; d1-omni-600M too weak |

### Related

Message provenance measurement (7.22.0): see [bench/findings/message-provenance-7.22.0.md](../bench/findings/message-provenance-7.22.0.md).

## Recall filter quick test (7.26.2)

One-off offline check of the decision-model recall filter before it became the default (`recall.decisionFilter.mode: on`, `minConfidence` 0.7). It measures what the filter would remove from already-assembled recall lists. It does not measure answer accuracy.

| Date | PLUR1BUS version | Protocol / method | Metric | Result | Decision |
|---|---|---|---|---|---|
| 2026-12-10 | 7.26.2 (filter code from the 7.26.x branch) | GroupMemBench (Finance, Healthcare, Manufacturing; question types knowledge_update, user_implicit, abstention). 52 questions, each with its stored top-30 recall list (1,560 documents, truncated to 300 chars). One decision-model call per question; per-document verdict `relevant`, `irrelevant` or `uncertain` with confidence. Reranker not called in this test. | Documents removed at threshold 0.95 | 0 of 1,560 (0.0 %); highest `irrelevant` confidence 0.86 | Too strict, filter would never act |
| 2026-12-10 | 7.26.2 | same | Documents removed at threshold 0.7 | 8 of 1,560 (0.51 %) in 5 questions; 7 of the 8 in abstention questions, 1 in a knowledge_update question | Default threshold 0.7 |
| 2026-12-10 | 7.26.2 | same | Documents removed at threshold 0.5 | 20 of 1,560 (1.28 %) in 6 questions | Not chosen |
| 2026-12-10 | 7.26.2 | same | Gold evidence cards removed (0.95 / 0.7 / 0.5) | 0 / 0 / 0. 38 gold cards (of 67 gold cards over 41 answerable questions) were present in the lists | No gold loss observed in this sample |
| 2026-12-10 | 7.26.2 | same | Latency per call (decision route) | p50 164 ms, p95 208 ms, max 367 ms | Within the recall budget |
| 2026-12-10 | 7.26.2 | same | Input tokens | 305,582 for 52 calls (mean 5,877 per recall of 30 documents); output tokens 69,836 | Documented as cost note; `mode: off` disables |

Verdict distribution over all 1,560 documents: 1,260 `relevant`, 223 `uncertain`, 77 `irrelevant` (only 8 of those reach 0.7).

Not comparable:

- This is not an accuracy benchmark. No answer model or judge was run, so these numbers cannot be compared with LOCOMO, LongMemEval or GroupMemBench accuracy tables.
- Sample: 52 of 60 planned questions (stratified, fixed seed); the run stopped when the 300k-token cap was reached (305,582, slightly over because the cap is checked before each call). 8 questions were not run.
- Abstention questions have no gold cards, so "no gold lost" says nothing about those 11 questions; 7 of the 8 removals fall there and were not judged for usefulness.
- The raw threshold counts above apply the confidence threshold only. The production guards (first three hits, canonical hits and core memories protected, at least min(5, n) kept, nothing removed when more than 60 % would go) were not simulated in full; for the 0.7 case all 8 removals were at positions 4 or later, so the guards would not have reduced them.
- Latency was measured against the hosted decision model from a single host, one sequential call at a time; local CPU decision models are not covered (they are too slow and the filter stays idle there).
- Recall lists come from an earlier GroupMemBench run on 7.21.10 (2026-11-30), not from 7.26.2 recall.

Raw per-question data is not published. Aggregates: `bench/results/recall-filter-quick-20261210/summary.json`.

## 7.27.0 paired LOCOMO check (2026-12-12)

This paired check compared PLUR1BUS 7.27.0 (commit `002201ea`) with run T on 7.21.11 using the same strict LongMemEval instructions. It preceded the [full run on 7.27.3](#locomo-full-run-on-7273-2026-12-13).

### Protocol

- **Sample:** 180 of the 1,540 LOCOMO questions (categories 1-4), the same question ids as in the 7.21.11 run. Stratified by conversation and category (40 cells, proportional, ranking by SHA-256 of seed and id; seed `20261212-t727`). All ten conversations are covered; categories 1/2/3/4 have 32/38/13/97 questions.
- **Ingest:** all ten conversations freshly captured with 7.27.0 (7.21.11 had reused older stores for three conversations).
- **Settings as in 7.21.11:** answer model gpt-6.2-sol, judge gpt-6.1-terra, embeddings text-embedding-3-large (3,072 d), reranker rerank-v5.0-fast, topN 30, candidateTopK 100, lexical arm on with 2,000 ms, production render, one answer per question.
- **Differences from the 7.21.11 run:** the render configuration was reconstructed from logged values (the original file no longer exists; the values 7.27.0 logged match), the answer client was created without retries (no errors occurred), and the rerank score cache was pre-filled as before, which lowers cost only.
- **Rule, written before the first paid call:** "similar" if the absolute difference is at most 3.0 pp and the 95 % interval of the difference (paired bootstrap over questions, 10,000 draws, seed 20261212, percentile interval) contains 0.

### Result

| | Accuracy |
| --- | ---: |
| 7.21.11 on the 180 ids | 79.4 % (143/180) |
| 7.27.0 | 78.9 % (142/180) |
| Difference | -0.56 pp, 95 % CI -2.78 to +1.67 pp |

Questions answered correctly only by 7.27.0: 2; only by 7.21.11: 3. Error slots: 0. Rerank applied to 180 of 180 questions. Verdict by the rule: similar.

| Category | n | 7.21.11 | 7.27.0 | Only 7.21.11 / only 7.27.0 correct |
| --- | ---: | ---: | ---: | ---: |
| 1 | 32 | 71.9 % | 75.0 % | 0 / 1 |
| 2 | 38 | 81.6 % | 76.3 % | 2 / 0 |
| 3 | 13 | 23.1 % | 23.1 % | 0 / 0 |
| 4 | 97 | 88.7 % | 88.7 % | 1 / 1 |

Categories are descriptive only. The pre-registered rule applies to the overall difference.

### Cost

Cohere rerank 862,072 tokens (144 calls, none unconfirmed; cap 1,000,000), OpenAI embeddings 277,605 tokens (cap 1,000,000), decision-model (JEV) calls 19 (cap 2,000). The run took about 12 minutes.

### Limitation

With 180 questions and 5 discordant pairs the interval is about 2.3 pp wide on each side and discrete, so its lower bound depends on the bootstrap seed (another seed gave -3.33 pp). The check excludes regressions larger than about 3 pp. It does not show equality to within 1 pp. The check covered LOCOMO only. Aggregates: `bench/results/2026-12-12-locomo-check-727/summary.json`; per-question data is not published.

### Date handling and judge check (2026-12-12)

We fixed three issues in the benchmark scripts. In `conv-26`, the runner used dates from empty sessions to set “now”, so it asked questions about 2.5 months after the last message. This affected 152 of 1,540 questions in the full 7.21.11 run (T). The runner now sets “now” to 24 hours after the last session with messages and sets the previously unset `validAt` to the same time. The year shift also missed four numeric gold answers in `conv-26`, leaving 2022 where 2024 was correct.

With corrected dates and the strict LongMemEval instructions, 7.27.2 scored 55/80 (68.75 %) against T’s 56/80 (70 %) on the same questions with Terra as judge. The [paired difference](../bench/results/2026-12-12-locomo-check-727/summary-80-date-fixed.json) was −1.25 pp (95 % bootstrap CI −6.25 to +3.75 pp). Both gains involved corrected gold years. The four gold corrections alone could change T by at most about 0.3 pp (4/1,540). T’s historical strict score remains 79.9 %.

In a separate 40-question diagnostic, Terra gave identical verdicts on 7.21.11 and 7.27.1 (32/40 each). The two temporal questions missed in the earlier check were ambiguous. Their gold answers assumed facts the conversations never established, including when someone started reading a book and who accompanied someone to an exhibition. The diagnostic found no date-handling bug in the plugin.

The 7.27.3 run switched judges from `gpt-6.1-terra` to `gpt-6.3-astra`. With the strict prompt on the same 80 answers from 7.27.2, Astra accepted 54 and Terra accepted 55, agreeing on 79/80 verdicts. Both rejected “Probably, yes.”, “Yes, likely.” and “Yoga.” The strict prompt treats qualified or partial answers as incorrect, even when the question asks for a likelihood or a single example. These rejections reflect a protocol limitation shared by both models. T retains its Terra scores because the original answer texts were not preserved.

With the Mem0 prompt, Astra accepted 69/80 answers (86.25 %) on 7.27.2 and 70/80 (87.50 %) on the same questions in the 7.27.3 run. This sample gave each category 20 questions. The full-run J-score of 89.35 % reflects the actual category sizes.

## Media space measurement (mac-1212)

Run `mac-1212`, 2026-12-11 23:49 to 2026-12-12 01:46 CET, three repetitions, PLUR1BUS 7.27.0 (unreleased integration branch, frozen bench code), harness in `bench/media-bench.mjs` and `bench/lib/media-*.mjs`, corpus manifest in `bench/data/media/manifest.json`. Raw per-query data stays in the local bench workspace (not published). Aggregates: `bench/results/media-mac-1212/media-mac-1212.json`.

The image corpus mixes 960 px previews and full-resolution originals from Wikimedia Commons; every image is scaled to a maximum edge of 1024 px before embedding. The corpus has 98 of the 100 targeted Lingua Libre words.

### Setup

| Date | Version | Protocol / method | Metric | Result | Decision |
|---|---|---|---|---|---|
| 2026-12-11/12 | 7.27.0 (unreleased) | Corpus: 461 images and 631 audio items in the media store (1,093 items counted by the harness), plus 3,000 German Wikipedia paragraphs as text noise. Images: Wikimedia Commons (250 gold images with 489 cross-checked queries (the retrieval table counts 494 text-to-image queries; the difference of 5 is not explained in the sources); the distractor set of 436 in the source mixes images (tulips, dandelions) with Lingua Libre Spanish/French word items and so does not match the 461 image count). Audio: 307 FLEURS German sentences (validation 147, test 160) and 98 Lingua Libre German words. Noise: `wikimedia/wikipedia` 20231101.de via Hugging Face. No real user memories. | Corpus size | 899 text-to-media queries (494 image, 405 audio) | Test corpus only |
| 2026-12-11/12 | 7.27.0 (unreleased) | Media embeddings: EmbeddingGemma 2, 768 dimensions, local endpoint on an Apple-Silicon laptop. Transcription and image description: Gemma 4 E4B Q4_0, local. Rerank: Cohere `rerank-v5.0-fast`. No query prefix. | Models | as listed | Text memory space (3,072 dimensions) not changed |

### Retrieval (mean of 3 repetitions, query prefix none)

| Date | Version | Protocol / method | Metric | Result | Decision |
|---|---|---|---|---|---|
| 2026-12-12 | 7.27.0 | text to image, n=494 | R@1 / R@5 / R@10 / MRR | 81.2 % / 98.2 % / 99.4 % / 0.884 | Above the 90 % R@5 gate (image caveat applies) |
| 2026-12-12 | 7.27.0 | text to audio, n=405 | R@1 / R@5 / R@10 / MRR | 83.4 % / 96.0 % / 98.2 % / 0.887 | Above the gate overall |
| 2026-12-12 | 7.27.0 | text to audio, sentences only (n=307, repetition 1) | R@1 / R@5 | 93.5 % / 98.7 % | Above the gate |
| 2026-12-12 | 7.27.0 | text to audio, single words only (n=98) | R@5 (reps 1-3: 86.7 / 87.8 / 87.8 %) | 87.4 % mean; R@1 54.1 % (repetition 1) | Below the 90 % gate for words; open |
| 2026-12-12 | 7.27.0 | image to text, n=44 | R@1 / R@5 / R@10 / MRR | 68.2 % / 90.9 % / 100 % / 0.776 | Informational; small n, borderline |
| 2026-12-12 | 7.27.0 | audio to text, n=404 | R@1 / R@5 / R@10 / MRR | 74.8 % / 75.5 % / 75.7 % / 0.752 | Not a gate path; see next row |
| 2026-12-12 | 7.27.0 | audio to text split (repetition 1): sentences n=306, single words n=98 | R@5 | 99.7 % / 0 % | Spoken single words land near long sentences in the embedding space (model effect, not a code defect); words need another route |

### Gates, text recall, cost

| Date | Version | Protocol / method | Metric | Result | Decision |
|---|---|---|---|---|---|
| 2026-12-12 | 7.27.0 | Cosine, text to medium | Gold p50 vs. other p95 | image 0.763 vs. 0.700; audio 0.862 vs. 0.782 | Basis for the relative gate |
| 2026-12-12 | 7.27.0 | Relative gate sweep, image | Gold kept / mean hits | 0.03: 99.2 % / 3.2; 0.05: 99.6 % / 7.1 | Proposed `relativeGate` 0.03 (image) |
| 2026-12-12 | 7.27.0 | Relative gate sweep, audio | Gold kept / mean hits | 0.05: 96.8 % / 5.8; 0.08: 98.8 % / 24.2 | Proposed `relativeGate` 0.05 (audio); a single 0.05 is the alternative |
| 2026-12-12 | 7.27.0 | Text recall under noise: 55 text queries (keyword extracts of FLEURS transcripts) against 3,000 noise paragraphs, without vs. with media arm | R@5 | 100 % vs. 100 %; 0 changed rankings | "Unchanged" criterion met, but see ceiling effect below |
| 2026-12-12 | 7.27.0 | Same, extra Cohere rerank tokens per recall (3 queries had media documents in the window) | mean tokens | 68 (1,841 without arm, 1,909 with) | Cost is small, but n=3 |
| 2026-12-12 | 7.27.0 | Fusion of media and text in the rerank window, n=55 | R@5 | 96.4 % | Informational |
| 2026-12-12 | 7.27.0 | Media arm time | p50 / p95; share within 1,000 ms | 88 ms / 209 ms; 99.8 % (repetition 1) | Proposed `armTimeoutMs` 1000 |
| 2026-12-12 | 7.27.0 | Release gate set by the maintainer | Recall@5 text to medium >= 90 % | measured 96.0 to 98.2 % (words 87.4 %) | Gate met for images and audio overall; not for single spoken words |
| 2026-12-12 | 7.27.0 | Cohere ledger | Tokens / calls / refusals | 886,883 confirmed / 495 / 0 (cap 2,000,000) | Within budget |

Ceiling effect: the 55 text queries are keyword extracts of the FLEURS transcripts, and only 3 of them had media documents in the rerank window. Both arms reach 100 %, so the test confirms "unchanged" but has little power to detect a regression. Harder, reworded queries are needed before the media arm is enabled by default.

### Speech and description quality, latency

| Date | Version | Protocol / method | Metric | Result | Decision |
|---|---|---|---|---|---|
| 2026-12-12 | 7.27.0 | Transcription of FLEURS de, 307 items (Gemma 4 E4B) | WER | 6.3 % over 6,622 words | Acceptable for retrieval |
| 2026-12-12 | 7.27.0 | Image descriptions, 43 proper names in 35 landmark items | Names mentioned | 11 of 43 (74 % missing) | By design: the prompt forbids guessing proper names; wrongly named names were not counted separately |
| 2026-12-12 | 7.27.0 | Embedding latency (3-rep range of p50) | image / audio / text p50 | 552 ms / 412 ms / 91 ms in repetition 1 (image p95 1,006 to 1,949 ms, audio p95 1,306 to 1,497 ms, text p95 166 to 267 ms) | Informational |
| 2026-12-12 | 7.27.0 | Transcription / description latency | p50 / p95 | transcription 1,090 to 1,283 / 1,763 to 2,332 ms; description 1,764 to 1,775 / 4,318 to 5,647 ms | Background jobs only |
| 2026-12-12 | 7.27.0 | Text query latency, warm (right after a media job) | p50 / p95 | 87 ms / 142 ms (means of 3 reps) | Informational |
| 2026-12-12 | 7.27.0 | Text query latency, cold (30 s idle) | p50 / p95 | 224 ms / 387 ms (means of 3 reps) | Informational |
| 2026-12-12 | 7.27.0 | Ingest errors | count | 1 of about 1,100 calls (request error) | Informational |

### Not comparable and not measured

- These numbers are **not comparable** with the LOCOMO, LongMemEval or GroupMemBench results in this document: different corpus (public images, spoken sentences and words, Wikipedia noise), different questions, different retrieval path (the media arm, not the text memory store).
- Media embeddings are 768-dimensional (EmbeddingGemma 2); the text memory space (3,072 dimensions) was not touched and not re-measured.
- Images are 960-px previews or originals (scaled to 1024 px), so phone photos are not represented.
- Not measured: the `telegram` and `downscale` variants, video (no corpus), and a query prefix (only "no prefix" was run). `minScore` and `maxSlots` need a shadow-mode run.
- Single run on one laptop; latency depends on that hardware and endpoint. Repetition ranges are small except for the latency p95 values.

## Not measured

- **LongMemEval-S and GroupMemBench** were last measured in full on 7.21.11 (2026-12-01). Later checks covered [message provenance on 7.22.0](../bench/findings/message-provenance-7.22.0.md), the 7.26.2 recall filter and a paired LOCOMO sample on 7.27.0. The full run on 7.27.3 covered LOCOMO only.
- **Configuration switches introduced in 7.23.0–7.25.2 were not measured.** The harness (`bench/run.mjs`) can set the recall and render switches added since 7.21.9, 7.23.0 and 7.24.0 (see "Messstand ab 7.24.0" in [bench/README.md](../bench/README.md)), but no result for them is published here. Treat them as unmeasured.
- **No independent reproduction** of any number on this page, and no comparison with other systems on a common protocol.
- **Media:** video, the `telegram` and `downscale` variants and query prefixes were not measured (see the media section).
