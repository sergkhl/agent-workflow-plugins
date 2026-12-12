# GLOSSARY.md Format

## Structure

```md
# {Context Name}

{Brief description of what this context is and why it exists.}

## Language

**Order**:
{The term's domain meaning and any distinction needed to use it correctly.}

**Invoice**:
A request for payment for an **Order**, sent to its **Customer** after delivery.

**Customer**:
A person or organization that places an **Order**.
```

## Rules

- **Use established vocabulary.** Clarify ambiguous or legacy alternatives when the distinction matters locally.
- **Keep definitions concise.** State the domain meaning and include the qualifications needed to distinguish related concepts.
- **Bold other glossary terms inside a definition.** When a definition mentions another term, write it as `**Order**`, and let the sentence around it say how the two relate.
- **Document domain terms whose meaning matters in this context.** Put implementation details in their technical documentation or ADR.
- **Group terms under subheadings** when natural clusters emerge. If all terms belong to a single cohesive area, a flat list is fine.

## Single vs multi-context repos

A context here is a bounded context in the DDD sense. Count bounded contexts, not packages or
directories: a monorepo with many packages can share one glossary. Split into a map only when the
same word legitimately means different things in different parts of the repository.

**Single context (most repos):** One `GLOSSARY.md` at the repo root.

**Multiple contexts:** A `GLOSSARY-MAP.md` at the repo root lists the contexts, where they live, and how they relate to each other:

```md
# Glossary Map

## Contexts

- [Ordering](./src/ordering/GLOSSARY.md): receives and tracks customer orders
- [Billing](./src/billing/GLOSSARY.md): generates invoices and processes payments
- [Fulfillment](./src/fulfillment/GLOSSARY.md): manages warehouse picking and shipping

## Relationships

- **Ordering → Fulfillment**: Ordering emits `OrderPlaced` events; Fulfillment consumes them to start picking
- **Fulfillment → Billing**: Fulfillment emits `ShipmentDispatched` events; Billing consumes them to generate invoices
- **Ordering ↔ Billing**: Shared types for `CustomerId` and `Money`
```

The skill infers which structure applies, preferring `GLOSSARY-MAP.md` / `GLOSSARY.md` over legacy `CONTEXT-MAP.md` / `CONTEXT.md`:

- If `GLOSSARY-MAP.md` exists, read it to find contexts
- Otherwise, if a root `GLOSSARY.md` exists, single context
- Otherwise, if `CONTEXT-MAP.md` or a root `CONTEXT.md` already exists, honor that existing file without migrating repository documents (ask if ownership is unclear)
- If none exists, create a root `GLOSSARY.md` lazily when the first term is resolved

When multiple contexts exist, infer which one the current topic relates to. If unclear, ask.
