---
name: improve-codebase-architecture
description: Use $improve-codebase-architecture to identify module deepening opportunities and explore a selected candidate.
disable-model-invocation: true
---

# Improve codebase architecture

Begin when the user names `$improve-codebase-architecture` (including its namespaced form) or this
skill path; continue the same invocation through follow-up turns. Deliver a visual report of useful
module deepening opportunities, then explore the user's chosen candidate. Implementation requires
an implementation request.

## Find useful candidates

Start with the user's named area or pain point. When none is named, use recent change history to
choose likely sources of friction. Consult the repository's domain glossary (`GLOSSARY.md`, or
`GLOSSARY-MAP.md`, falling back to an existing `CONTEXT-MAP.md` / `CONTEXT.md`) and relevant ADRs,
and use [codebase-design](../codebase-design/SKILL.md) for the design criteria. Use the domain
glossary for domain nouns and the exact `codebase-design` vocabulary (`module`, `interface`,
`implementation`, `depth`, `seam`, `adapter`, `leverage`, `locality`) for architecture; do not
substitute "component," "service," "API," or "boundary."

Look for complexity spread across callers, interfaces that expose implementation choices, and
changes or tests that require crossing too many files. Test whether removing a suspected shallow
module actually removes complexity or merely pushes it to callers. Delegate independent candidate
investigations when it could save time or improve quality, following the
[delegation guidance](../../references/delegation.md), then compare their evidence in one report.

## Present the report

Write an HTML report in the OS temporary directory unless the user requests another format or
location, then open or show it through the host's supported preview and report its path. Choose
whatever layout, styling, and diagramming tools best communicate the findings.

Include a header identifying the repository, reviewed scope, and date. Give each candidate an
anchor and cover affected files, observed friction, proposed change, benefits framed in
`codebase-design` terms (locality, leverage, test surface), a before/after visual, recommendation
strength, and any substantive ADR conflict. End with a top recommendation linking to its candidate
anchor and naming any decision that must be settled before detailed design or implementation. Check
the rendered artifact for clipped text or broken visuals before handing it over.

Let the user select a candidate before detailed interface design. If the request already selects
one, proceed with it instead of asking again.

## Explore the selected candidate

Use [grilling](../grilling/SKILL.md) for consequential choices and
[domain-modeling](../domain-modeling/SKILL.md) for resolved terminology and durable tradeoffs.
These helpers are within this invocation's design scope. Record meaningful decisions in their
adopted homes; avoid creating documents for temporary preferences. For requested interface
alternatives, use [Design It Twice](../codebase-design/DESIGN-IT-TWICE.md).
