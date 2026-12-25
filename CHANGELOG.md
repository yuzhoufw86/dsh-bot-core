# Changelog

All notable public changes are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases use
[Semantic Versioning](https://semver.org/).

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
