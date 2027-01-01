# Knowledge Graph Design

## Summary

Add a local-first Knowledge Graph to the existing Review UI. It helps users
explore how saved memories, pending candidates, lifecycle events, diagnostics,
and privacy-safe provenance relate to one another. The default experience is a
2D graph with a list fallback; optional 3D is implemented ahead of the remaining
broad usability refinements, while the graph's privacy, accessibility, and
performance requirements remain in force.

The feature is delivered as a sequence of small issues under parent epic
[#142](https://github.com/mohamadalhusseinie/openmembrane/issues/142) rather
than one large change. The first release target is smooth interaction with up
to 500 entities on a typical developer machine.

## Goals

- Let users discover related project knowledge through a visual graph.
- Explain provenance and lifecycle without storing raw session transcripts.
- Infer conservative, explainable relationships locally.
- Let users correct inferred relationships with audited manual changes.
- Keep 2D and list-based workflows fully functional; 3D is optional.

## Non-Goals

- Persisting complete AI conversation transcripts.
- Automatically changing memory approval, rejection, merge, or supersession
  state because of a graph relationship.
- Hosted graph storage, accounts, or cloud processing.
- Supporting more than 500 returned entities in the initial release.

## Entities And Privacy

The graph is scoped to a project and can represent these node categories:

- Active and superseded saved memories.
- Pending memory candidates.
- Audit events and diagnostics relevant to represented memory lifecycle.
- Privacy-safe source-session summaries.
- Metadata groupings for tags, scopes, and memory types.

Session nodes expose only data that OpenMembrane already stores on a memory
source: tool, session identifier, and a saved short excerpt where one is
available. Any displayed time is labeled as the memory or candidate extraction
or persistence time; current storage does not provide the actual source-session
date. A missing session identifier is represented by a privacy-safe
unknown-source grouping. The feature must not introduce complete transcript
storage.

Secret candidates, secret-like strings, and secrets detected by existing safety
checks are excluded from graph nodes, edges, inference input, API payloads, and
exports. Confidential content follows existing local-access policy and must be
excluded from generated static exports by default.

## Relationship Model

Add a durable local relationship record with:

- Stable identifier and project identifier.
- Source and target entity references, each with entity kind and identifier.
- Relationship type: `related_to`, `supports`, `depends_on`, `conflicts_with`,
  `duplicate_of`, `supersedes`, `derived_from`, or `tagged_with`.
- Origin: `inferred`, `manual`, or `derived`.
- Confidence and human-readable rationale.
- Created, updated, and removed lifecycle timestamps/status.

Existing duplicate metadata is projected as a `duplicate_of` relationship with
`derived` origin. Other conflict, supersession, source-session, tag, scope,
type, audit, and diagnostic metadata are represented as `derived`
relationships or graph nodes as appropriate. Persisted manual relationships
must remain separate from inferred and derived relationships. A manual
relationship or removal overrides a conflicting inference without deleting the
underlying inferred evidence.

Override identity is the directed source, target, and relationship type.
Different types between the same endpoints can coexist: `related_to` and
`conflicts_with`, for example, are not mutually exclusive. To correct a type,
remove the original relationship and create the replacement; the removal keeps
the original inferred evidence but prevents it from resurfacing.

Memory, candidate, audit-event, and diagnostic references are validated within
their project. Historical candidates remain referenceable through durable
duplicate-rejection audit metadata, including candidate targets; a removed
relationship alone cannot authorize a purged candidate. Approved-candidate
placeholders are editable when a saved-memory audit event links them to an
existing privacy-safe memory. Tags and sessions are
virtual groupings rather than separately persisted records.

Creating, removing, or overriding a manual relationship writes an audit event.
Graph relationships are informative only and never trigger destructive memory
actions.

## Local Relationship Inference

Inference runs locally when graph data is refreshed or affected records change.
It uses deterministic, conservative signals:

- Shared tags.
- Compatible scope and memory type.
- Shared saved source-session identifiers.
- Existing duplicate, conflict, and supersession metadata.
- Bounded text similarity.

Each inferred relationship includes evidence, such as the shared tags or
matching session identifier, and a confidence value. Low-confidence text-only
matches are not persisted or returned by default. Inference is deduplicated,
bounded for the 500-entity target, and deterministic for identical inputs.

The implementation (`inferRelationships` in `packages/core`) combines signals
with a noisy-OR score: shared tags, a shared source session, and text
similarity (token Jaccard over at most 64 tokens per entity) each contribute;
compatible scope and type only strengthen another signal. Defaults: at most 500
entities, at most 8 `related_to` links per entity, a 0.4 minimum confidence,
and a 0.6 minimum for text-only matches. Each entity contributes at most 32
tags (from at most 128 inspected); secret-like tags and session identifiers,
checked in any letter case, are excluded before scoring. A rationale that would
look secret-like falls back to value-free evidence. Duplicate, conflict, and
supersession metadata produce typed links with confidence 1 (at most 32 per
entity) and suppress redundant `related_to` links. Metadata edges already
projected as `derived` are not recorded again as `inferred`, so each
relationship has one provenance record. Pending candidates are guaranteed 20% of
the entity budget so saved memories cannot starve them. Options are clamped to
safe bounds. The project service exposes this as
`refreshInferredRelationships`, which validates the full batch before persisting
it in one write with `inferred` origin. Daemon and client exposure arrives with
the graph API.

## Review UI And API

Add a Knowledge Graph view to `apps/review-ui`, served by the existing
`npm run review-ui` command. The project-scoped service owns all graph reads
and mutations. Those operations are exposed through the daemon protocol and
`@openmembrane/client`; the Review UI consumes that client and must not access
relationship storage directly. The graph APIs return bounded, redacted nodes
and edges plus filterable entity details.

The initial 2D view supports:

- Search and filters by node and relationship type.
- Pan, zoom, node selection, and focus on a selected node's immediate
  neighborhood.
- A node inspector showing details, relationship rationale, confidence, origin,
  and existing review actions where applicable.
- A legend that distinguishes entity categories and inferred, manual, and
  derived relationships.
- A list/table fallback for non-spatial navigation.
- Clear empty, loading, validation-error, and server-failure states.

### Implemented Filter Controls

Search and the **Filters** disclosure are separate from the **View** and camera
controls. Open **Filters** to choose **What to show** (saved memories, memory
proposals, activity events, diagnostics, source sessions, and tags) and **How
items are connected** using labeled checkboxes. An unchecked group includes all
its types; choosing multiple types includes any of those types. Relationship
filters limit connections, not the items returned.

Search and checkbox changes remain drafts until **Apply filters** or Enter in
the search field. The applied summary and filter count describe the last
submitted filters; a separate message marks unapplied changes. **Clear filters**
clears both search and type selections and immediately reloads the unfiltered
graph. Relationship edits refresh using the applied filters, not an unapplied
draft. An edit saved while the graph is still loading restarts that load, so
the result includes the edit. Switching between 2D, 3D, and the list does not apply or discard drafts.
The filter panel supports normal Tab navigation, Space to toggle checkboxes,
and Escape to close it and return focus to **Filters**.

### Implemented Knowledge Workspace

The initial view answers "What does this project know?" with a **loaded-data
overview**, not a dense all-entity drawing. Saved memories are grouped by their
stored memory type; three example memories provide direct reading and
neighborhood entry points. These are metadata groupings, not generated
semantic topics. Proposals are separate from saved knowledge, and supporting
evidence includes tags, source sessions, activity events, and diagnostics.
Counts describe the currently loaded, filtered graph, not project-wide totals;
the existing 500-entity limit and truncation warning still apply.

Choose a memory type, saved memories, proposals, evidence, or **Explore all
loaded items** to enter the graph. The selected category restricts the drawing
locally without changing the submitted API filters. Reading an example or
following a connection opens that item's immediate neighborhood, which can
include neighbors outside the category or submitted filters, as in the
existing entity-detail API. **Knowledge overview** returns to the overview
without clearing filters. Applying nonempty search/type filters opens all
matching loaded items; **Clear filters** returns to the unfiltered overview.
Renderer and list changes retain the selected exploration and inspector.

**Expand workspace** uses an in-app dialog, not browser/OS fullscreen.
Background controls become inert, Tab and Shift+Tab wrap inside (including
from the programmatically focused workspace heading), and **Restore workspace**
or Escape restores the previous focus. Escape in the filter panel closes that
panel first. The exit remains reachable while scrolling. The drawing occupies
the main stage; selection reveals a separately scrollable desktop inspector
and announces the selected item, or a loading failure, to screen readers.
On narrow screens details follow the drawing and have their own bounded scroll
region. Full item content and review actions come first; technical metadata
and relationship-editing tools remain available through disclosures. Connected
items are named by an excerpt of their content or summary (falling back to
their label or reference), so same-type neighbors stay distinguishable, and
can be selected directly; keyboard focus moves to the inspector while the item
loads and stays there if loading fails. Toggling the inspector's neighborhood
control keeps keyboard focus and any open relationship form. Cancelling a
relationship form returns focus to the control that opened it, and a refresh
that replaces the focused control moves focus to the inspector, the redrawn
item, or the workspace heading. Following a connection while a relationship
save is pending still opens that item's neighborhood, even
if the graph itself fails to refresh.

**Fit graph** recovers the currently visible drawing. Resizing or expanding
the workspace keeps the current 3D camera position and direction; the camera
refits only when the displayed graph changes or on request. **Navigate** contains
zoom, **Center selection**, and **Focus neighborhood** controls. Focusing a
neighborhood fits its bounds; **Show category graph** restores the selected
category. **Center selection** is unavailable while the selected item is not
in the drawing. Two-dimensional zoom is centered on the current viewport; wheel zoom
applies each increment immediately, while button zoom is animated
(repeated presses add up). 3D
fitting accounts for aspect ratio and graph bounds. Foreground 3D geometry is
capped at 22 CSS pixels in diameter (32 for highlighted nodes), so zooming
cannot turn a nearby node into an occluding shape. Short, user-triggered
camera and expansion transitions respect reduced motion and are cancelled on
superseding interaction, hidden views, and renderer disposal. No idle animation
loop runs.

The API rejects malformed filters, invalid entity or relationship types, missing
entities, and requests over the configured entity limit with safe user-facing
errors. Default graph responses contain at most 500 entities.

### Implemented Manual Editing

In both the 2D and list views, select a node and use **Add relationship** in
the inspector to create an outgoing link to another loaded node (including
neighbors loaded by entity detail). Use filters to load other targets.
Each listed relationship offers **Override link** (or **Edit manual link**) and
**Remove link**. Overrides keep the original direction and type, including
incoming links. To correct a type, remove the original and add its replacement.
The inline form shows the operation, direction, and evidence-preservation
behavior; failed submissions preserve the entered rationale for retry.

The service, not the browser, requires nonblank rationale for all manual
`conflicts_with` and `supersedes` creations, overrides, and removals. Other
types allow an optional explanation. All explanations are limited to 500
characters and checked for secret-like content before persistence. The daemon
and client expose `createRelationship` and `removeRelationship`, with the local
Review UI acting only as a validated proxy.

Creation and removal responses mask private source-session IDs in rationale
using the same sanitizer as graph reads, without rewriting stored evidence.
Even retained relationship IDs cannot authorize removal when an endpoint is
missing or excluded by the current privacy-filtered graph, including legacy
raw-session references.

Manual decisions are durable and take priority over inferred and derived edges
with the same directed source/target/type key, including after refresh and
restart. Inferred records retain their rationale and confidence. Removing a
projected provenance link also captures its derived evidence locally before
writing the manual removal. Every successful mutation records its rationale,
endpoints, type, status, confidence, and overridden stored relationship IDs
in the audit log. Graph edits never approve, reject, update, or supersede
memories or candidates and do not publish GitHub Team memory proposals.

## Implemented Optional 3D Mode

The explicit 2D/3D mode controls share the loaded graph, filters, selected node,
inspector, neighborhood focus, and relationship mutations. The 2D view remains
the default, and the list view is available in either mode. The local Three.js
and OrbitControls modules are served from the installed package; rendering
does not use a CDN, remote assets, or an external service.

The 3D view provides orbit, pan, zoom, reset, hover, selection, keyboard node
navigation, and neighborhood focus. Its relationship-aware spatial layout
responds to graph links. Inferred links are solid, manual links are dashed, and
derived links are dotted; color is not the only provenance cue. Motion is
limited to user-controlled camera movement and short focus/zoom transitions,
with reduced-motion preferences disabling transitions and lowering orbit
sensitivity. Rendering pauses while the graph is
hidden, and switching to 2D disposes the WebGL renderer. If graphics
initialization or the WebGL context fails, the UI reports the error and returns
to the still-usable 2D and list views.

The user-approved issue #140 priority update allows optional 3D to proceed
before the remaining broad usability refinements recorded in #135. It does not
waive the graph's privacy, accessibility, or performance requirements and does
not mark #135 complete.

Developers can run `npm run preview:graph -- 61327` to inspect a local
500-node, 1,000-relationship synthetic fixture without starting the daemon or
reading or writing project memories. This fixture is for UI and interaction
validation only.
The preview identifies its synthetic data in the graph workspace and explicitly
labels writes as disabled; it must not be interpreted as real project memory.

## Delivery Issues

These delivery issues are tracked by parent epic
[#142](https://github.com/mohamadalhusseinie/openmembrane/issues/142).

### 1. Define And Persist Typed Memory-Graph Relationships

- Add relationship domain types, local storage, migration support, core APIs,
  lifecycle behavior, and audit events.
- Cover all initial relationship types, including `duplicate_of`, and entity
  references.
- Support `inferred`, `manual`, and `derived` relationship origins, with
  projected existing metadata marked as `derived`.
- Verify secret content cannot enter relationship records.

### 2. Build Deterministic Relationship Inference

- Derive bounded, explainable inferred links from approved signals.
- Persist rationale and confidence.
- Deduplicate results and omit low-confidence text-only relationships.

### 3. Add Knowledge Graph API To Review UI

- Add project-scoped graph operations to the service, daemon protocol, and
  `@openmembrane/client`.
- Have Review UI routes delegate through the client without direct storage
  access.
- Return safe, bounded project graph payloads and entity details.
- Include privacy-safe session nodes and saved excerpts only when present.
- Add filters, search, input validation, and redaction coverage.

### 4. Create A 2D Knowledge Graph Exploration View

- Add the Knowledge Graph navigation entry and 2D graph interaction.
- Add filtering, search, inspector, focus mode, legend, and list fallback.

### 5. Add Provenance And Lifecycle Overlays

- Show safe source-session paths, source excerpts, candidate approval paths,
  duplicates, conflicts, supersession chains, audit events, and diagnostics.
- Make inferred, manual, and derived relationships visually distinct.

### 6. Add Manual Relationship Review And Editing

- Allow users to create, remove, and override relationships.
- Preserve inference evidence independently and give manual decisions priority.
- Require a rationale for conflict and supersession corrections.

### 7. Harden Performance, Privacy, And Accessibility

- Verify smooth interaction with a representative 500-entity fixture.
- Add bounded expansion and pagination behavior, keyboard controls,
  reduced-motion behavior, export exclusions, and accessible fallback coverage.
- Verify no raw transcript retention or secret exposure.

### 8. Add Optional 3D Knowledge Graph Mode

- Implemented: reuse the daemon-backed graph API and shared 2D controls.
- Implemented: add camera, focus, hover/selection, reduced-motion behavior,
  provenance styling, lazy initialization, and 2D/list recovery.
- Validate the representative 500-entity interaction target on the supported
  preview environment; observed timings are environment-specific.

## Testing

- Unit tests for relationship persistence, lifecycle, validation, and audit
  logging.
- Tests for all relationship origins and projection of existing metadata as
  `derived`.
- Deterministic inference tests covering evidence, confidence, deduplication,
  limits, and excluded low-confidence matches.
- Tests proving manual edits override inferred links without destroying evidence.
- API tests for redaction, limit enforcement, filtering, invalid requests, and
  privacy-safe session representation.
- Review UI tests for filters, selection, inspectors, list fallback, empty and
  failure states, and reduced-motion behavior.
- A representative 500-entity fixture for interaction and performance checks.

## Dependencies And Sequencing

Issues 1 through 4 establish the usable 2D/list exploration workflow. Issues 5
and 6 add provenance overlays and manual relationship management and may
proceed independently after issue 4. The original sequencing placed issue 8
after issue 7; the user-approved priority update instead allows #140 to deliver
optional 3D before the remaining #135 usability refinements. Issue 7's
performance, privacy, and accessibility requirements still apply, and #135
remains open until its work is independently complete.
