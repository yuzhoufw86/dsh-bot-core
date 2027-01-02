# Changelog

All notable public changes are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases use
[Semantic Versioning](https://semver.org/).

## [0.3.8] - 2027-01-02

### Changed

- Automatic user-profile learning now follows the strengths of Hermes' separate
  `USER.md` profile:
  - Only user-authored messages are eligible profile evidence. Assistant
    summaries, scheduled reminders, runtime wrappers, one-off task state and
    inferred tone/topics/tools are not.
  - Automatic items must be explicitly stated (`basis: stated`, confidence 1)
    and include an **exact contiguous quote** that occurs in a captured user
    message. Paraphrased quotes, inferred automatic items and unsupported
    fields are skipped with a bounded warning.
  - Entries are neutral declarative facts about the user, never instructions
    to the assistant; task procedures remain skills or working memory.
  - The user profile now has its own content budget (`maxProfileChars`,
    default 1375 characters), independent of item count and other growth
    sections. Adding or expanding an entry beyond the budget is refused with
    a consolidation hint. The growth prompt budget defaults to 3600 characters
    so the complete bounded profile and its framing remain visible.

### Fixed

- The admin Growth tab now renders the user profile in Hermes-like category
  groups (preferences, goals, needs, communication, boundaries, context) with
  stated/inferred labels, evidence excerpts, update dates and a
  `used/limit` profile budget counter. Unsupported/inferred items that came
  from earlier versions remain visibly marked as hypotheses until revised or
  forgotten; new automatic items cannot be inferred.
- Existing 0.3.7 automatic profile items whose provenance was the older
  ungrounded review are transparently demoted to `inferred` hypotheses
  (confidence at most 0.6, origin `legacy-unverified-auto-profile`) when read,
  and persisted on the next mutation. Their content and evidence are not
  deleted; an explicit revision can restore stated status. New grounded
  automatic items use the distinct origin `model-authored-grounded-profile`.

## [0.3.7] - 2027-01-02

### Fixed

- Bot admin tabs now show one unmistakable active state: a tinted surface,
  brand-colour border and inset underline, bold primary label, and no browser
  focus outline competing with the selection. Inactive and disabled tabs stay
  visually distinct. Regression coverage asserts exactly one selected tab and
  the contrasting active/inactive styles.
- Growth-page vocabulary is now Bot-neutral (no hard-coded Xiaoqiu in the
  hint, response, tentative-note or practice labels), and empty sections say
  no verifiable record exists yet instead of looking like a loading failure.
- Data-root ownership now decides whether an owner is live from the **highest**
  generation only. An obsolete lower-generation record left without a release
  marker can no longer become "active" again after a newer generation has
  released, even when its old PID was recycled by an unrelated OS process.
  This restores activation after a real crash-history edge case while keeping
  live-owner exclusion and fail-closed torn-record handling intact.

### Added

- The due growth review also extracts at most three evidence-backed durable
  user-profile observations from that Bot's own recent short-term evidence.
  Every item requires a supporting excerpt, valid category and stated/inferred
  basis; credentials and unsupported items are refused. A Bot with completed
  turns but an empty profile gets one startup bootstrap review that only fills
  the profile and does not record an early reflection or reset reflection
  cadence. Existing profile items are supplied to avoid duplicates. Startup
  scheduling reads the durable growth record without relying on the host's
  not-yet-reported admission roster, then waits for that Bot to become admitted
  before writing telemetry or profile entries. This makes the catch-up work on
  a real restart rather than only in a live test fixture.
- Automatic review attempts now persist bounded, non-content telemetry
  (`autoReview`: started/running/completed/declined/invalid-json/timeout/error/
  no-evidence status, review counters and accepted profile counts). The admin
  Growth tab shows the last status and counts so an operator can distinguish a
  running review, a refusal, an error and genuinely absent data without
  exposing model prompts, evidence prose or credentials.

## [0.3.6] - 2027-01-02

### Fixed

- Restored plugin loading on DSH 0.4.1-alpha.2. Cordis now validates a plugin
  apply result as an effect (undefined/null or a valid disposer); returning the
  BotCore runtime object made the host report `Invalid effect` and unload the
  plugin after startup. The entrypoint now returns `undefined`, while cleanup
  remains owned by its registered disposer. Regression tests assert the entry
  contract and keep the mounted service behavior covered separately.

## [0.3.5] - 2027-01-01

### Fixed

- Completed native Bot turns now have a second, idempotent capture path on
  `turn-stopping` when the `session/event` listener is not delivered by the
  running host. This fills the short-term pool only from the Bot's own durable
  completed turn and never captures a failed or unfinished turn. The hook waits
  for the exact turn that stopped, bounded by retry backoff, instead of treating
  an older completed turn as success. `session/event` observation is registered
  globally and Bot membership is resolved against the live lifecycle roster
  rather than a startup-time empty snapshot.
- When the host lacks proactive attachment delivery, a registered Bot task
  snapshot can be delivered as a checked text notice explicitly marked
  `attachmentDelivered: false`. The original `unsupported_message` fallback no
  longer discards the whole delivery; no notice is reported as an attachment.
- Meetings now give each served participant a separate post-meeting response
  turn over the final minutes. Their own understanding, retained disagreement
  and actions are persisted to their own long-term and short-term memory before
  the creator's minutes DM reports them. Each participant gets an independent
  time budget and bounded retry count; an already persisted response is resumed
  without asking the model again. Failed follow-ups remain warnings, never
  fabricated memories, and a delivered meeting with incomplete follow-ups is
  recorded as `completed_with_warnings` rather than `completed`.
- Meeting autopilot resolves optional native controller services through
  `ctx.get()` with a bounded readiness retry. A Cordis inject error on a direct
  property read no longer masquerades as a missing controller, and one failed
  discussion speaker no longer cancels all remaining speakers; the configured
  consecutive-failure bound still ends discussion safely.

### Added

- Due growth review: after `reflectEveryTurns`, the host asks the model to
  reflect over a bounded window of that Bot's own recent short-term evidence.
  Only a valid, explicit model-authored reflection is stored, with periodic
  trigger and review-channel provenance; a declined or malformed reply does
  not count as a reflection. Already-due reviews are also queued once at
  startup to catch up after a restart. Review waits for durable turn capture
  but not for optional LLM curation, so a curator that later forgets an
  ephemeral entry cannot erase the evidence before the review reads it.

## [0.3.4] - 2026-12-28

### Changed

- Reorganized the standalone Bot admin page into a persistent Bot rail and a
  focused, tabbed workbench. Selection, runtime status and workspace metadata
  stay visible without repeating a full Bot definition in the list.
- Moved session bindings into the selected Bot's “Sessions & delivery” tab.
  Only that Bot's bindings are shown as compact rows; bindings owned by other
  Bots are reduced to a count and long session IDs no longer widen the page.
- Grouped private memory and growth into their own tabs, and moved new-Bot and
  guide content out of the main management flow while preserving every
  existing Bot, binding, delivery, memory and growth action.
- Kept runtime controls ahead of the Bot edit form and collapsed editing until
  requested, so the first view stays action-oriented. The Bot rail now spells
  out status and shows an explicit zero binding count.
- Made the admin tabs keyboard-navigable with roving focus and Arrow/Home/End
  keys. Changing the selected Bot clears identity-specific session and memory
  drafts, and Bot-scoped tabs keep the current Bot name in view.

### Verification

- Regression tests cover keyboard tab navigation, draft clearing on Bot switch,
  Bot-scoped session rows and collapsed overview editing. The complete suite
  passed 205 tests with 1 optional real-host contract test skipped
  (205 passed, 1 skipped, 0 failed).

## [0.3.3] - 2026-12-26

### Changed

- Ordinary Bot turns now default to a minimal context: stable charter,
  user-profile and growing-self core, plus the bounded rolling short-term
  memory. Completed long-term memory entries, earlier transcripts, growth
  moments/reflections/checkpoints, outreach state and shared material are
  retrieved only when needed instead of being pasted into every prompt.
- Added `context.autoLoadPrivateMemories` and
  `context.autoLoadGrowthDetails`, both defaulting to `false`; setting either
  to `true` explicitly restores the previous compatibility preload path under
  its existing size budgets. Tools, lifecycle/admission checks and Bot
  isolation continue to apply to on-demand reads.

### Added

- `bot_session_history` (`list`, `search`, `read`) for read-only,
  character-bounded and paginated retrieval of earlier native dialogue from
  the currently bound Bot's own sessions. It excludes runtime reminders,
  reasoning and tool traffic, reports an unavailable native backend
  explicitly, and never switches or revives a cold Agent session.
- Prompt guidance naming the on-demand memory, history, shared-memory and
  shared-requirement tools without suggesting that absent material does not
  exist.
- Opt-in `meetingAutopilot`: after a Bot successfully creates a meeting,
  bounded rounds run automatically in fresh Bot-bound sessions using only the
  public transcript. The creator drafts and closes the minutes, then the
  facilitator delivers them through that Bot's saved and verified
  `meeting-minutes-dm` private target. Private memory is never copied into
  the transcript, and uncertain deliveries are not resent after restart.

### Verification

- Added four on-demand history/context tests covering transcript filtering,
  same-Bot list/search/read isolation, explicit unavailable-backend behavior,
  minimal default context and opt-in legacy preload. Existing lifecycle,
  Hindsight and manifest tests assert that compatibility preload, tool
  registration/counts and permissions remain enforced.
- Both the complete source suite and the unpacked public release tarball pass
  189 tests with one optional `dsh-im` host-contract test skipped when its
  external environment path is not set (188 pass, 1 skipped, 0 failed).
- Added six meeting-autopilot tests for config bounds, successful bounded
  turns, deterministic failure fallback, disabled-default manual behavior,
  pending-delivery resume, and at-most-once restart of an interrupted send.
  The complete source suite then passed 194 tests with one optional
  `dsh-im` host-contract test skipped (195 total, zero failed).

## [0.3.2] - 2026-12-26

### Added

- Bounded, Bot-scoped short-term rolling memory built directly into BotCore.
  It captures one digest per completed native turn without calling a model,
  persists independently of the long-term memory store and Hindsight, injects
  only a bounded excerpt for the bound Bot, and exposes `bot_short_memory` for
  list, search, remember, update, merge and forget.
- Optional coalesced auxiliary-model curation every two completed turns by
  default, with explicit route selection or host auxiliary/default model
  fallback. Timeouts, malformed replies and unavailable model services leave
  the deterministic pool intact; `autoCurate: false` disables those calls.
- Documentation and configuration for short-term-only operation without
  Hindsight, shared requirements, growth or another memory plugin.

### Verification

- Five new short-term memory tests cover configuration, Bot isolation and
  mutation, capacity/TTL/deduplication/credential filtering, automatic
  completed-turn capture, and successful and malformed curation. The complete
  suite passes 184 tests with one optional real-host contract test skipped when
  its local environment path is not configured.

## [0.3.1] - 2026-12-25

### Added

- Native workspace integration for every configured Bot, including workspace
  registration, automatic creation of bound desktop sessions, migration of
  historically bound sessions through public workspace services, and rollback
  when a move fails.
- IM session pre-bind integration for compatible `dsh-im` installations, with
  explicit binding precedence and per-Bot workspace assignment.
- Durable Bot task ledger and task tools: create, list, control and publish;
  native schedule adaptation, pinned delivery targets and outbox receipts.
- Public project documentation, an MIT license and package repository metadata.

### Changed

- Private memory remains copied into model context only for the bound Bot and
  only from bounded active records; corrections keep a superseded chain and
  forgetting keeps an audit record rather than claiming physical erasure.
- Growth wording describes the Bot's own observations and self-adopted
  practices, not user approval.

### Verification

- The single-process Node test suite covers stores, lifecycle, workspace
  bridge, schedules, task ledger, delivery receipts, admin RPC and client
  contracts. A release candidate archive is tested after unpacking; see the
  GitHub Release notes for the checks tied to that asset.

### Earlier development

Before the first public source release, internal iterations added Bot
identity and private memory, the optional private growth loop, shared
requirements, native workspaces and task delivery. Only `0.3.1` is a prepared
public source release; no earlier tags or public assets are implied.
