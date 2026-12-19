---
name: docs-hygiene
description: Use $docs-hygiene to consolidate documentation into authoritative, useful definitions and procedures.
disable-model-invocation: true
---

# Documentation hygiene

Review the requested documentation for clear ownership and current value. Cover both concerns in
the pass that best fits the material.

## Authorization boundary

Begin when the user names `$docs-hygiene` (including its namespaced form) or this skill path.
Continue that invocation through follow-up turns until completion, cancellation, or a scope change.
A repository mention does not activate a sweep. Apply it to the requested documentation set;
a repository-wide sweep requires that scope.

Preserve every document in Git before consolidating or deleting it. Commit uncommitted content
first, then consolidate or delete it in a later commit so the original remains retrievable.

## What to read

Start with the requested documents and their actual consumers. Follow links to the relevant
glossary, ADRs, plans, or runbooks when ownership or consistency depends on them.

Use [delegation](../../references/delegation.md) for independent audits of document areas. The
coordinating agent reconciles overlaps and ownership conflicts before consolidation and owns the
preservation and deletion commits.

When the requested set includes planning or release coordination, apply the repository's explicit
policy or the [lifecycle defaults](../plan-lifecycle/references/conventions.md#manual-hygiene-and-age).
Close eligible delivered work in this pass and propose holds for inactive unfinished tasks. This
manual invocation is the trigger; do not add a scheduler or start implementing follow-up tasks.

## Canonical ownership

Each architectural concept, decision, data model, interface contract, and implementation plan should
have **exactly one** canonical definition. For every duplicated or overlapping section, ask:

- Which document should be authoritative?
- Is each responsibility assigned to exactly one component?
- Are domain boundaries and dependency directions explicit?
- Is the same concept described differently across ADRs, plans, and TODOs?

Consolidate into the canonical location and replace repeated explanations with links. Surface
substantive conflicts; ask the owner when authority or intended behaviour remains unresolved.

The usual ownership split: ADRs own durable policy and reasoning; repository instructions and
maintained runbooks own operational mechanics; source types and migrations own implemented
interfaces and persisted shapes; plans own design and acceptance. Link rather than restating.

## Decoupling overgrown documents

When a single canonical Markdown document grows large or accumulates multiple loosely coupled
topics (for example, exceeding ~150 to 200 lines or a section exceeding ~3,500 characters):

- Split it into a concise top-level hub document that holds only shared invariants and links to
  focused topic sub-documents (for example, `docs/<topic>/*.md`).
- Assign every rule, threshold, or table to **exactly one** sub-document; replace repeated
  restatements in sibling docs or skills with direct links so future edits never drift.
- Update entry-point instructions, skill references, and any documentation-indexing allowlists
  (such as memory or search path allowlists) so downstream readers and indexers follow the split
  automatically.
- Keep each sub-document scoped with clean `##` / `###` headings and concise current truth rather
  than accumulating dated change logs (Git holds history).

## Current value

Every retained architectural element and documentation section must be traceable to at least one of:

- a validated user or system requirement;
- a concrete downstream consumer;
- an invariant, risk, or non-functional requirement;
- an executable test, acceptance criterion, or operational need.

Classify each item as **Keep** (necessary and correctly scoped), **Simplify** (necessary but
over-designed), **Merge** (duplicates another responsibility or section), **Defer** (plausible future
value, not currently justified), or **Remove** (obsolete, contradictory, or low-value).

Keep material that serves a current purpose, simplify or remove obsolete material, and record
unresolved decisions in the owning task: a plan, an active TODO entry, or a held index entry.

## Inventories and evidence

- Link current inventories to their authoritative command or definition.
- Keep operational summaries focused on current measurements and invariants. Retain historical
  evidence according to its owning workflow's purpose and retention rules.
- Never commit machine-specific facts (absolute home paths, local tool revisions, device UDIDs)
  into shared tracked docs; write discovery commands instead.

## Output

Explain meaningful removals and consolidations, then complete the authorized cleanup. Ask only
when unresolved ownership or scope would change the result. Carry existing authorization through
the cleanup. Deletions get their own commit, whose message names what was deleted and where its
content now lives.
