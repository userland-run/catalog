-- SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-UEL
-- Copyright (C) 2026 And The Next GmbH - https://userland.run
--
-- Executor heartbeats: a running attempt whose heartbeat stops is failed
-- within minutes (db.expireLeases) instead of at lease expiry.
ALTER TABLE attempts ADD COLUMN heartbeat_at TEXT;
