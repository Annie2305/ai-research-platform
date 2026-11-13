# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

This is a **single-context** repo. Its domain docs live where the project already keeps them, not in the default `GLOSSARY.md` + `docs/adr/` layout.

## Before exploring, read these

- **Glossary:** the `## Glossary` section of [`docs/specs/ai-research-platform-spec.md`](../specs/ai-research-platform-spec.md) (spec v0.4). If a root `GLOSSARY.md` is added later, it takes precedence.
- **ADRs:** [`docs/decisions/initial-adrs.md`](../decisions/initial-adrs.md). It's a single file, currently holding ADR-001 to ADR-022. Read the ADRs that touch the area you're about to work in. The file's own rule applies: ADRs are **never edited in place**, only superseded by a new ADR. The one exception is a status-line pointer to the ADR that superseded it.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill creates them lazily when terms or decisions actually get resolved.

## File structure

```
/
├── docs/specs/ai-research-platform-spec.md   ← § Glossary
├── docs/decisions/initial-adrs.md            ← ADR-001 … ADR-022
├── apps/
└── packages/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in the spec's Glossary. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-012 (Pi runtime packages and integration boundary), but worth reopening because…_
