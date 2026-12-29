---
name: new-endpoint
description: Implement a new HTTP API endpoint or extend an existing public API contract in this repository. Use for route, validation, authorization, service, contract, consumer, and API test changes; not for internal-only refactors.
---

# New HTTP endpoint

Deliver the smallest complete vertical slice, not just a route handler. Follow the nearest `AGENTS.md` and existing reference implementations; they define architecture, naming, conventions and verification commands. Inspect actual routes, contracts, tests, consumers and the owning service before implementing.

## Define the contract

- Establish the HTTP method/path, purpose, authorization (public, operator, or tenant), request path/query/header/body inputs and response/status/error shapes. Match existing route naming and error envelopes; do not invent new conventions or speculative functionality.
- Classify the change: additive or breaking, read or mutation, synchronous or asynchronous. Preserve existing client behavior; explicitly identify any breaking contract, migration, new required field, or external consumer impact before implementing an incompatible change.
- Design pagination for potentially unbounded lists via the repository's established cursor semantics, stable ordering, explicit limits and next-cursor behavior. For retriable mutations use the existing idempotency contract where appropriate; distinguish new operations, replays, conflicts and lost-response recovery. Do not introduce a second idempotency mechanism.
- Specify which context is trusted. Derive tenant identity from authenticated context, not client-provided IDs; scope reads/writes and ownership checks accordingly. Separate operator and tenant privileges. Validate all untrusted request fields at the transport boundary and pass parsed/defaulted values inward once; enforce business invariants in the owning domain.

## Implement

- Follow the feature's controller → service → repository/adapter boundaries and constructor dependency injection. Register the handler with the existing router and appropriate middleware. Controllers map transport DTOs, call service contracts and map responses; no direct persistence or orchestration logic in handlers.
- Add service/repository operations only as needed. Enforce atomicity, concurrency, constraints, authorization and error mapping at their owning boundaries. Keep migrations explicit/versioned if the schema changes; never edit applied migrations. Preserve secret redaction and one request log/error envelope.
- Update the repository's authoritative API contract, docs and applicable SDKs/consumer interfaces in the same change. See repository-specific steps below. Do not manually maintain parallel independent schemas unless required by established design. Do not publish SDKs, deploy, or modify another repo without authorization. Report any needed follow-up release or consumer upgrade.

## Complete the API surface

- Read and follow [the Bruno skill](../bruno/SKILL.md) to update the individual domain API request(s), applicable scenarios, and contract coverage checks. A new endpoint is not complete if clients can neither discover nor exercise it in the collection. Do not reorganize unrelated folders as part of an endpoint change.
- Add focused HTTP tests with real router/middleware validation; domain/service and integration tests as warranted. Exercise success, malformed/missing inputs, defaults and optional variants, auth/role denial, cross-tenant access, not-found/conflict/error behavior, and pagination/idempotency/concurrency where part of the contract. Assert actual persisted state or side effects when relevant; do not use a vacuous empty-result assertion.
- Run the relevant repo verification commands and check contract-to-route/SDK/Bruno alignment. Report what passed, failed, or was not run and why. Run mutating/external tests only against disposable fixtures, not live tenants; no paid calls by default. Avoid broad validation rewrites, abstractions or CI expansion.

## AgenticVerse specifics

- Follow the Agent controller reference slice in `src/web-server/agent/agent.controller.ts` and feature service/repository interfaces described in `AGENTS.md`. Register bound Express handlers with the protective middleware; use existing `@validateRequest` Zod body/query/params/headers contracts and typed validated values/tenant locals, not a second validator.
- Controller registration and Zod schemas are the current implemented contract; keep API documentation/examples aligned with them and any existing contract checks. Do not create a speculative OpenAPI or SDK generation framework.
- Run appropriate npm typecheck/build/test and real isolated PostgreSQL integration checks for persistence/auth changes. If the change affects El Capitan integration, verify the pinned public SDK contract; do not rely on its internal packages or DB tables.
