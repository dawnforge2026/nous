---
name: skill-distiller
description: Distill repeated debugging friction into concise agentskills.io SKILL.md drafts or INVARIANTS.md proposals for owner review.
---

# Skill Distiller

Use this skill when a session resolves a non-obvious failure after retries or discovers a reusable workflow.

## Procedure
1. Capture a structured `## Friction` note with exact `Symptom`, `Root Cause`, and `Deterministic Fix`.
2. Redact all tokens, keys, cookies, internal IPs, or personal identifiers before drafting.
3. Prefer creating or updating an L3 `skills/<name>/SKILL.md` draft (0 permanent context cost).
4. Only propose an L2 `INVARIANTS.md` rule when an agent would never know to search for it; keep total invariants strictly `<= 30` entries and `<= 2 KB` (specify `removeInvariantIds` if pruning is required).
5. Submit the draft to Hub `skill_drafts` for owner approval; never write directly into the Knowledge Git repo without approval.
