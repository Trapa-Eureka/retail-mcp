# Changelog

This project follows the [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) format.

For the implementation/test evidence behind each entry, see the corresponding task (Txx) section in `docs/TASKS.md`; for the per-finding resolution/test cross-reference of the pre-release adversarial reviews, see `docs/010_FINDING_TEST_CROSSREF.md`. Publishing happens only by pushing a `v*` tag → GitHub Actions (`release.yml`) runs the full checks and then `npm publish --provenance`.

## [Unreleased]

## [0.3.1] - 2026-12-29

Small fixes to error messages and to what happens when a send fails, and simpler cron setup in the README. File formats and settings are unchanged.

### Changed

- The README registers the daily scan and the weekly reorder run in cron with one command each, without opening an editor, and gives a command to remove them. Other cron jobs are kept, and registering again replaces the line instead of adding another.

### Fixed

- The error for an unknown `store_id` lists the registered store ids. It used to point to `sync_status`, which does not return them.
- `inventory_status` rejects inputs it does not have (for example `sku` or `product`) with an error that names the accepted ones. It used to ignore them and return every item.
- Errors in an SCM receipts CSV give the line of the file, not the position of the data row (the first data row is line 2, not row 1).
- CSV format errors (wrong column count, bad or unclosed quote) no longer give a line number that is too high when a quoted value contains a CRLF line break.
- A run whose email send fails prints its `run_id` with what to do next, and writes a `send_failed` log line. The id used to be only in the `agent_send_log` table.
- A `retail-mcp-reorder` preview (dry-run) no longer requires `RESEND_API_KEY`/`MAIL_FROM`.
- Repository only: the `npm run migrate` error for a missing `DATABASE_URL` no longer says to add it to `.env`, which that script does not read.

## [0.3.0] - 2026-12-28

Mostly fixes, but **check your files before upgrading**: sales period and receipt dates must now be written year first, and all running retail-mcp processes must be stopped. The commands now also read the settings file, so a scheduled run can start sending real email (all three explained below).

### Fixed

- The MCP server reports the package version to clients. 0.2.0 reported `0.1.0`.
- The README's cron and launchd examples use the full paths of `node` and the command. cron's short `PATH` found neither.
- A branch scan that fails before sending its report (rejected inventory file, unreadable folder, database or setting problem) now emails the reason when run with `SEND_MODE=live --confirm`: once a day for the same failure of the same file, at once for a different one. Before, no email went out at all.
- A negative `stock_qty` in a branch inventory file is computed as 0 and listed in the alert email, as the SPEC says, instead of rejecting the whole file. The branch snapshot writes it as 0, so HQ mode (which still rejects negative values) accepts it.
- Row numbers in inventory file errors are the file's own line/row numbers again when there are blank lines (CSV and XLSX).
- MCP query tools and the reorder report count the sales read from inventory files, not only Loyverse receipts.
- The folder scan skips Excel lock files (`~$*.xlsx`) and `._` files, keeps the low-stock alert when the SCM receipts store cannot be decided, and no longer cuts SKUs or store names at a `:`.
- Running onboarding again no longer overwrites `template-example.csv`, and no example file is added to a watch folder that already holds an inventory file (the newer example would have been scanned in place of the real data).
- XLSX formula cells that compute 0 are read as 0 instead of rejecting the whole file. CSV rows made only of commas are skipped.
- XLSX date cells without a date format are read as Excel serial numbers instead of as 1970. Bare numbers and years outside 2000–2100 are rejected as sales period dates.
- HQ mode applies branch files oldest first, so an older copy no longer overwrites newer stock, and exits with code 1 when a branch file fails.
- The release workflow refuses to publish a tag that does not point at a commit on main.
- Where macOS hides the network address from a process, every Mac reports the same one, so a lock held by another computer on a shared folder could be taken over although the hostnames differed. The hostname now decides there. So on a macOS virtual machine that hides the address, or for a lock left by an earlier version, a crash lock needs deleting by hand if the hostname has changed since.
- After a Wi-Fi or VPN change, the lock left by a crashed process was taken for another computer's and had to be deleted by hand. Locks now also record a hashed machine identifier. It works on a physical Mac whatever the network, and on Linux until the next reboot as long as the hostname stays the same, and likewise on Windows until the next reboot or system clock correction (there it starts PowerShell once per run); macOS virtual machines and Windows containers behave as before. A lock left by an earlier version still needs deleting by hand in that situation.
- Two processes could open the same embedded database, silently losing writes: when `RETAIL_MCP_DATA_DIR` was spelled differently (trailing slash, symlink), when their locale or time zone differed (for example cron and a terminal), or when both reclaimed a crashed process's lock at once. **Stop all running retail-mcp processes when upgrading.**
- A blank `RETAIL_MCP_DATA_DIR=` (as in `.env.example`) opened an in-memory database, so nothing was kept. It now means the default directory.
- An unreachable `DATABASE_URL` server is reported with the cause instead of a blank line.
- `npm run cleanup` and `npm run migrate` also print the cause when the database cannot be reached.
- `npm run cleanup` reads the settings file in the run folder, so it cleans the database configured there, and prints the target database before counting or deleting rows.
- Loyverse refund lines store their discount with a flipped sign, like quantity and amount. Rows loaded earlier are not rewritten.
- A `SCM_RECEIPTS_STORE_ID` that is not in the inventory file is reported with the cause and the fix instead of a foreign key violation.
- `inventory_status` with `below_days_cover` keeps items without sales history that are below their `low_stock_threshold`, instead of hiding every item without a days-of-cover figure.
- `npm run cleanup` refuses a fractional `CLEANUP_RETENTION_DAYS`. A value such as `0.001` would have deleted almost every log and snapshot row.
- A reorder summary that was cut off or refused is left out instead of mailed, the summary call gives up after 30 seconds without retrying, and a missing `ANTHROPIC_API_KEY` sends the table without a summary instead of stopping the run.
- On a CSV/Excel-only database, queries and the reorder report use the file scan time as `data_last_synced_at` instead of warning that receipts/inventory were never synced. A stale warning names the store whose scans stopped or whose file has not changed for longer than `STALE_THRESHOLD_HOURS`. Run one scan after upgrading to record it. The snapshot CSV now carries its source file's modification time.
- The `date` column of the SCM receipts file must be written year first too. `01/09/2026` was read as 9 January, and slash or dot dates could land one day early east of UTC. **Receipt files with day- or month-first dates need the column reformatted.** Receipt rows already stored under the shifted date are not removed, so re-reading the same file can leave both rows in `purchase_receipts` (alerts and reconciliation use the current file only; a direct query of the table would count both).
- HQ consolidated mode warns when branch files give the same SKU different `low_stock_threshold` or `pack_size` values, and says which one is stored.
- In HQ consolidated mode, a blank `low_stock_threshold` or `pack_size` in one branch file no longer erases the value from another branch.
- Sales period dates must be written year first (`2026-09-01`). `01/09/2026` was read as 9 January; it is now rejected with an explanation. **Files that use day- or month-first dates need the column reformatted.**
- Branch snapshots no longer all have to share the name `snapshot.csv`: onboarding saves `CSV_SNAPSHOT_FILE_NAME`, and HQ mode warns when one store appears in two files. Branches set up earlier need to run onboarding again and delete the old `snapshot.csv`.
- Onboarding says that an empty database answer keeps an existing `DATABASE_URL`, and `none` removes it.
- A failure to process the SCM receipts file is now sent by email even when nothing is low on stock, and `retail-mcp-scan` exits with code 1.
- Onboarding asks for the business timezone and saves `BUSINESS_TIMEZONE`; the README's `claude mcp add` command passes it to the MCP server.
- `retail-mcp-scan`, `retail-mcp-reorder`, `retail-mcp-migrate` and `retail-mcp` now read `.env` from the folder they run in (the MCP server only if the file contains `CSV_MODE`), so the settings saved by onboarding take effect (before, the scan stopped with "CSV_WATCH_DIR is not set"). Variables already set in the environment take precedence, and empty `KEY=` lines count as unset. Onboarding also expands a leading `~` in folder answers. Note: if your settings file already has `SEND_MODE=live` and your cron line passes `--confirm`, real email can now be sent.
- `explore_sql` now runs queries that end in a `--` comment, or in a semicolon followed by a comment. Before, they failed with a syntax error.
- XLSX inventory files whose `store`, `product` or `sku` cells are numbers (for example a typed barcode) are now read. Before, the whole file was rejected with "… is a required column", so no alert was produced. Leading zeros shown by a zero-padded number format are kept.
- `explore_sql` no longer rejects a semicolon inside a string or quoted name (for example `where name <> '; x'`) as a second statement.

### Security

- Upgraded dependencies with published advisories, including `csv-parse` 7 and the minimum versions of `@modelcontextprotocol/sdk` and `zod`. `unzipper` (used by `exceljs`) is a time-limited audit exception (`docs/005` SEC-006).

## [0.2.0] - 2026-09-04

English-only release. The package, its README on npmjs.com and every message the tools print are now English. The input file format changed (see **Breaking** below), hence the minor bump.

### Added

- `retail-mcp-onboard` asks for the store/branch name (question 3, default `Main Store`) and writes it into the `store` column of the generated example template. Store and product names are row data in your inventory file, never fixed in the tool.
- Migration runner reports `rebaselined` ids (see Changed) so operators can tell a one-time checksum rewrite from a real content change.

### Changed

- All documentation, code comments, log/error messages, CLI prompts, email templates and test data are now English.
- **Breaking**: the CSV/Excel inventory template and the SCM receipts CSV use English column names. Files with the previous Korean headers are no longer accepted — regenerate the template with `retail-mcp-onboard` (or rename the header row) and re-export SCM receipts with the new headers.
  - Inventory template: `매장명` → `store`, `상품명` → `product`, `SKU` → `sku`, `재고수량` → `stock_qty`, `판매수량` → `sales_qty`, `판매기간시작일` → `period_start`, `판매기간종료일` → `period_end`, `단가` → `unit_price`, `통화` → `currency`, `저재고임계치` → `low_stock_threshold`, `포장수량` → `pack_size`.
  - SCM receipts CSV: `일자` → `date`, `구분` → `type`, `상품코드` → `sku`, `상품명` → `product`, `수량` → `qty`, `단가` → `unit_price`, `거래처` → `vendor`; the `type` values `입고`/`출고` → `inbound`/`outbound`.
- Snapshot export header row is now English (`store,product,sku,stock_qty,sales_qty,period_start,period_end,low_stock_threshold,pack_size`).
- Migration runner: checksums are now computed over the SQL with full-line `--` comments and blank lines removed, and the recorded checksums of the eight 0.1.0 migrations are re-baselined automatically on first run (the SQL files changed only in their comments, which were translated) — no user action needed.

## [0.1.0] - 2026-09-04

First public publish (`@shiz_son/retail-mcp@0.1.0`). Includes both v0.1 (Loyverse path, production deployment on hold) and v0.2 (CSV/Excel channel).

### Added

- Five MCP query tools (`sell_through`/`inventory_status`/`stockout_risk`/`reorder_suggestions`/`sync_status`) + conditional `sync_now`/`explore_sql` (disabled by default in production).
- Reorder suggestion agent (`agent/reorder.ts`, Loyverse path) — dry-run by default, `SEND_MODE=live && --confirm` double gate.
- CSV/Excel folder-watch channel (v0.2, the next actual release target) — branch mode (low-stock alerts + guaranteed daily digest) and HQ mode (multi-branch consolidated queries), interactive onboarding CLI (`npm run onboard`).
- SCM receipts reconciliation (inventory consistency verification, CSV fallback), pack-size rounding.
- Embedded PGlite adopted as the default warehouse — works without `DATABASE_URL` (no need to create a Neon or similar account).
- Five executable commands for npm-installed users — `retail-mcp` (MCP server), `retail-mcp-onboard` (setup), `retail-mcp-scan` (inventory file scan + low-stock alerts), `retail-mcp-reorder` (Loyverse reorder suggestions), `retail-mcp-migrate` (external DB migration). `retail-mcp-scan`/`retail-mcp-reorder` were added after the pre-publish check found the gap that "after installing, there is no command to run the core functionality" (2026-09-04).
- `retail-mcp-onboard` also asks for email sending settings (Resend API key and sender address) as an optional step — if left empty, it explains that only preview (dry-run) is available.
- `explore_sql` (arbitrary read-only SQL query tool) — function blocklist + `BEGIN READ ONLY` double defense, disabled by default in production.
- CI (`.github/workflows/ci.yml`) — supported OS/Node matrix, coverage threshold, real Postgres component tests, dependency audit/secret scan/SBOM.

### Changed

- Warehouse retention policy (`agent_send_log`/`inventory_snapshots`) consolidated into `npm run cleanup` (dry-run by default, `--confirm` double gate).
- Permission/isolation policy for `explore_sql`/`sync_now` strengthened to require a dedicated DB role.

### Fixed

Resolved the issues found in the adversarial review in preparation for npm publish (`docs/004`~`008`, 33 findings) — for the full list and the per-finding resolution commit/test cross-reference, see `docs/010_FINDING_TEST_CROSSREF.md`:

- **Packaging**: removed `private`, registered `bin`/`main`, allowlist-based tarball (97→63 files), license/metadata, fresh-install verification of the published tarball.
- **Security**: blocked `explore_sql` READ ONLY bypasses (advisory locks/`set_config`), CSV/XLSX size/row/cell limits, CSV formula injection escape, atomic `.env` write with 0600, approved-exception management for dependency vulnerabilities.
- **Data accuracy**: pack size preserved round-trip through snapshot export/import, tombstones for vanished SKUs/stores (no physical deletion), no re-sending on repeated runs over the same file + guaranteed at least one digest per day, atomic snapshot write that is safe even if the process dies mid-write, precise three-state distinction for nullable fields (not specified / explicit deletion / value), suppression of definitive warnings when SCM opening inventory or periods mismatch.
- **Operational reliability**: file lock release guaranteed even when `db.close()` fails, prevention of PID-reuse/other-host lock misjudgment, deterministic selection among files with identical mtime, separate `unknown` status for email send timeouts + idempotency key, structured JSON logs.
- **Test/release gates**: coverage threshold extended to risky modules outside core (explore_sql/warehouseFactory/provider/CLI), real Postgres service component tests in CI, clean tarball install verification on the supported OS/Node matrix, automated dependency audit (fail-open/fail-closed policy), secret scan, and SBOM.

### Security

- `explore_sql` function blocklist (advisory locks/`set_config`/backend control/file and remote access) — closes session side-effect bypasses that a `BEGIN READ ONLY` transaction alone cannot stop.
- Size/row/cell-length limits for large and zip-bomb CSV/XLSX files, formula injection escape.
- `.env` written atomically with 0600 permissions — secrets are neither committed nor exposed to other users.
- `npm audit` against the published tarball (release gate) + lockfile-based `npm audit` (CI on every PR, explicit fail-open/fail-closed policy) + committed-secret pattern scan + SBOM (CycloneDX) generation.
