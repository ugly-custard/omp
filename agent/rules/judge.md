---
description: How to phrase judge()/judge_batch() calls — the judge role is Jev (System One encoder) with self-hosted Laya as fallback, not an LLM
---

The `judge` role routes to Jev (`opencode-zen-judge/jev-1.13-free`, free tier, ~0.8 s, 32k context) and falls back to Laya (`laya/typed-decisions`, self-hosted, 1024-token context) when Jev's daily quota (~250 requests per IP) runs out. Both are encoders that score how well a text matches each option's description in one pass. Neither reasons.

**Use it for:** routing/filing, category, phishing or prompt-injection flags, urgency levels, tool selection among a few described tools, relevance yes/no, pairwise "which response is better" (Jev only; Laya is at chance), first-pass guardrails.

**Don't use it for:** arithmetic, dates or durations, multi-step policy/rule logic, sarcasm, small-vs-frontier model routing (no model tested beats chance). Reason about those yourself or use `completion()`.

**Phrasing (written so the Laya fallback still works):**
- Write criteria as concrete definitions with the signals to look for, not bare labels. Keep options mutually exclusive and include an `other` option.
- Prefer `choice` with keys `L0…Ln` over `score` for levels: on Laya `score` measured 33% vs 52%. Map the chosen key back to the level index yourself.
- Never put labelled examples in `state`; few-shot measured 14–28 points worse on encoders.
- One positively phrased decision per question. Split compound questions and batch them in one call.
- Keep `state` short and relevant (subject, sender, first paragraph, error line); Laya truncates past ~550 words.
- Large bulk jobs spend Jev's daily quota; once it's gone, judgments fall to Laya and get slower and weaker.

**Reading answers:**
- Ignore the returned `confidence` and `action.act_probability` as certainty.
- Certainty for choice = top probability − second probability; for bool = `abs(p − 0.5) * 2`. Escalate low-margin answers and never let a judgment drive irreversible actions without verification.
