-- SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
-- Copyright (C) 2026 And The Next GmbH - https://userland.run
--
-- Feasibility triage (ADR-0018).

-- Per-engine verdicts of each import generation (the full triage is in R2).
CREATE TABLE verdicts (
  import_id   TEXT NOT NULL REFERENCES imports(id),
  generation  INTEGER NOT NULL,
  engine      TEXT NOT NULL,                 -- riscv | wasm | node | riscv-node | boa
  verdict     TEXT NOT NULL,                 -- impossible | blocked | risky | plausible | likely
  reasons_json TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (import_id, generation, engine)
);

-- Exact-match knowledge learned from deterministic failures: this app version
-- on this engine, with this toolchain and runtime, failed for this reason. It
-- stops an identical rebuild; broader rules go to tools/import/knowledge/ by
-- reviewed pull request.
CREATE TABLE knowledge_learned (
  ecosystem        TEXT NOT NULL,
  package          TEXT NOT NULL,
  version          TEXT NOT NULL,
  engine           TEXT NOT NULL,
  toolchain_digest TEXT NOT NULL,
  runtime_version  TEXT NOT NULL,
  failure_class    TEXT NOT NULL,
  reason           TEXT NOT NULL,
  culprit          TEXT,                      -- dependency named by the failure, if any
  import_id        TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  PRIMARY KEY (ecosystem, package, version, engine, toolchain_digest, runtime_version)
);

-- Demand signal for runtime planning (ADR-0012): how often a missing engine
-- capability ruled an engine out.
CREATE TABLE engine_gaps (
  capability      TEXT NOT NULL,
  engine          TEXT NOT NULL,
  runtime_version TEXT NOT NULL,
  count           INTEGER NOT NULL DEFAULT 0,
  last_import_id  TEXT,
  last_app        TEXT,
  last_seen       TEXT NOT NULL,
  PRIMARY KEY (capability, engine, runtime_version)
);
