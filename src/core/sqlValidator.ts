/**
 * The **first line of defense** with which `explore_sql` (v0.2 backlog, the pre-approved
 * guardrail 4 exception that DESIGN §6 announced by name) filters user SQL before execution.
 * **It is not the real line of defense** — that is `adapters/exploreSqlExecutor.ts` running the
 * SQL only inside a `BEGIN READ ONLY` transaction (the Postgres engine itself rejects every
 * write in it, including advancing sequences). The validation here is blocklist-based and known
 * to be imperfect — its purpose is to improve UX by rejecting "obviously wrong requests" with a
 * fast, clear error before execution, not to pretend to be the only safeguard (defense in depth
 * — in the same spirit as the CLAUDE.md error message convention, it states the cause
 * specifically).
 *
 * No external IO — pure string inspection only (core/ principle).
 */

const FORBIDDEN_KEYWORDS = [
  "insert",
  "update",
  "delete",
  "drop",
  "alter",
  "create",
  "truncate",
  "grant",
  "revoke",
  "copy",
  "vacuum",
  "reindex",
  "call",
  "execute",
  "merge",
  "do",
  "listen",
  "notify",
  "unlisten",
  "refresh",
  "security",
  "lock",
  "reset",
  "discard",
  "prepare",
  "deallocate",
  "cluster",
] as const;

/**
 * Blocks **function calls** with session side effects by full function name (TASKS T30,
 * SEC-001/002 response). Review 005 demonstrated that the `\bword\b` matching of
 * `FORBIDDEN_KEYWORDS` lets names joined by underscores such as `pg_advisory_lock` through —
 * no word boundary forms around "lock" (`_` is also regex `\w`). Here the full function name
 * is matched exactly to block that bypass.
 *
 * - advisory lock family: `BEGIN READ ONLY` blocks table/sequence writes but not this
 *   session-level side effect (demonstrated in 005 — the lock remained after rollback). READ
 *   ONLY alone is therefore not safe, so it is blocked here.
 * - `set_config`: the executor itself uses it to set `statement_timeout`
 *   (exploreSqlExecutor.ts) — user SQL calling the same function again could revert that value
 *   (005 SEC-002). The function is blocked for users entirely — it is not needed for read-only
 *   queries.
 * - file/remote access family (`lo_import`/`lo_export`/`dblink*`/`pg_read_file` etc.): side
 *   effects outside the scope of a READ ONLY transaction (disk IO, network connections), so
 *   blocked.
 * - backend control family (`pg_terminate_backend`/`pg_cancel_backend`/`pg_reload_conf`/
 *   `pg_rotate_logfile`): affects other sessions/server processes.
 *
 * **This list is not complete either** — volatile functions not listed here (e.g. `nextval`)
 * still pass, and in that case `BEGIN READ ONLY` is the final line of defense (demonstrated by
 * test, `tests/exploreSqlExecutor.test.ts`). The real line of defense is not this blocklist but a
 * dedicated DB role without permission to execute dangerous functions (SPEC §18, DESIGN §12.4)
 * — this list is merely a low-cost extra layer that blocks two known concrete bypasses.
 */
const FORBIDDEN_FUNCTION_CALLS = [
  "pg_advisory_lock",
  "pg_advisory_lock_shared",
  "pg_advisory_unlock",
  "pg_advisory_unlock_all",
  "pg_advisory_unlock_shared",
  "pg_advisory_xact_lock",
  "pg_advisory_xact_lock_shared",
  "pg_try_advisory_lock",
  "pg_try_advisory_lock_shared",
  "pg_try_advisory_xact_lock",
  "pg_try_advisory_xact_lock_shared",
  "set_config",
  "pg_terminate_backend",
  "pg_cancel_backend",
  "pg_reload_conf",
  "pg_rotate_logfile",
  "lo_import",
  "lo_export",
  "dblink",
  "dblink_connect",
  "dblink_exec",
  "pg_read_file",
  "pg_read_binary_file",
  "pg_ls_dir",
] as const;

const IDENTIFIER_START = /[A-Za-z_\u0080-\uffff]/;
const IDENTIFIER_PART = /[A-Za-z0-9_$\u0080-\uffff]/;
const WHITESPACE = /[ \t\n\r\f\v]/;

function unterminated(what: string): Error {
  return new Error(`The SQL has a ${what} that is never closed. Close it and run again.`);
}

/** Index just past the `--` comment at `from` — it ends before a newline or a carriage return. */
function skipLineComment(sql: string, from: number): number {
  let i = from;
  while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i++;
  return i;
}

/** Index just past the block comment at `from`. Postgres block comments nest. */
function skipBlockComment(sql: string, from: number): number {
  let depth = 0;
  let i = from;
  while (i < sql.length) {
    if (sql.startsWith("/*", i)) {
      depth++;
      i += 2;
    } else if (sql.startsWith("*/", i)) {
      depth--;
      i += 2;
      if (depth === 0) return i;
    } else {
      i++;
    }
  }
  throw unterminated("block comment");
}

/**
 * Postgres joins string pieces separated by whitespace/line comments that include a newline, and an
 * E'...' string keeps its backslash escapes in the following pieces. Returns the index just past the
 * next piece's opening quote, or null when the string does not continue.
 */
function findContinuation(sql: string, from: number): number | null {
  let i = from;
  let sawNewline = false;
  while (i < sql.length) {
    const c = sql[i]!;
    if (WHITESPACE.test(c)) {
      if (c === "\n" || c === "\r") sawNewline = true;
      i++;
    } else if (sql.startsWith("--", i)) {
      i = skipLineComment(sql, i);
    } else {
      return c === "'" && sawNewline ? i + 1 : null;
    }
  }
  return null;
}

/** Index just past the quoted string/identifier whose opening quote is at `from`. */
function skipQuoted(sql: string, from: number, backslashEscapes: boolean): number {
  const quote = sql[from]!;
  let i = from + 1;
  while (i < sql.length) {
    if (backslashEscapes && sql[i] === "\\") {
      i += 2;
    } else if (sql[i] !== quote) {
      i++;
    } else if (sql[i + 1] === quote) {
      i += 2;
    } else {
      const next = backslashEscapes ? findContinuation(sql, i + 1) : null;
      if (next === null) return i + 1;
      i = next;
    }
  }
  throw unterminated(quote === "'" ? "string" : "quoted identifier");
}

/**
 * Strips comments for validation only — the SQL text used for actual execution is preserved as-is
 * (the original is returned). Comment markers inside strings, quoted identifiers and dollar quotes
 * are not comments, so this follows the Postgres lexing rules (assuming the default
 * `standard_conforming_strings=on`). Quoted contents are kept, so they are still checked.
 * The result has the same length as `sql` (each comment becomes that many spaces), so an index into
 * it is also an index into the original.
 */
function stripSqlComments(sql: string, blankQuotedSemicolons = false): string {
  let result = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    let end = i + 1;
    if (sql.startsWith("--", i)) {
      end = skipLineComment(sql, i);
      result += " ".repeat(end - i);
      i = end;
      continue;
    }
    if (sql.startsWith("/*", i)) {
      end = skipBlockComment(sql, i);
      result += " ".repeat(end - i);
      i = end;
      continue;
    }
    if (c === "'" || c === '"') {
      end = skipQuoted(sql, i, false);
    } else if (IDENTIFIER_START.test(c)) {
      while (end < sql.length && IDENTIFIER_PART.test(sql[end]!)) end++;
      const word = sql.slice(i, end).toLowerCase();
      if (word === "e" && sql[end] === "'") {
        end = skipQuoted(sql, end, true);
      } else if (word === "u" && sql.startsWith('&"', end)) {
        throw new Error(
          'Unicode-escaped identifiers (U&"...") are not allowed in explore_sql. Write the name ' +
            "as-is and run again.",
        );
      }
    } else if (c === "$") {
      // "$" opens a dollar quote only at the start of a token ("a$$" is an identifier, above).
      const tag = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(sql.slice(i));
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        if (close === -1) throw unterminated("dollar-quoted string");
        end = close + tag[0].length;
      }
    }
    const token = sql.slice(i, end);
    // Only quoted tokens are longer than one character and can contain ";".
    result += blankQuotedSemicolons && end - i > 1 ? token.replaceAll(";", "_") : token;
    i = end;
  }
  return result;
}

/**
 * True when a ";" outside quotes and comments is followed by more SQL. The executor's bound
 * parameter is the backstop: Postgres refuses multiple statements in a prepared statement.
 */
function hasSecondStatement(sql: string): boolean {
  const code = stripSqlComments(sql, true).trim();
  return code.replace(/;\s*$/, "").includes(";");
}

/**
 * Validates that `sql` is a single SELECT/WITH (CTE) query statement. On success returns the
 * SQL with any trailing semicolon removed (comments are kept, so the result can end in a `--`
 * comment — put a newline after it before appending anything); on violation throws an error
 * carrying the cause.
 */
export function validateReadOnlySql(sql: string): string {
  const trimmed = sql.trim();
  if (trimmed === "") {
    throw new Error("SQL is empty. Enter a query statement starting with select or with.");
  }

  const stripped = stripSqlComments(trimmed);
  const withoutTrailingSemicolon = stripped.trim().replace(/;\s*$/, "");

  if (hasSecondStatement(trimmed)) {
    throw new Error(
      "Only a single SQL statement is allowed — multiple statements cannot be chained with " +
        "semicolons. Keep only one statement and run again.",
    );
  }

  if (!/^(select|with)\b/i.test(withoutTrailingSemicolon)) {
    throw new Error(
      'Only query statements starting with "select" or "with" (CTE) are allowed — explore_sql ' +
        "is read-only.",
    );
  }

  for (const keyword of FORBIDDEN_KEYWORDS) {
    if (new RegExp(`\\b${keyword}\\b`, "i").test(withoutTrailingSemicolon)) {
      throw new Error(
        `The SQL contains a forbidden keyword ("${keyword}") — explore_sql allows only ` +
          "SELECT/WITH queries that do not change data. Remove that part and run again.",
      );
    }
  }

  for (const fn of FORBIDDEN_FUNCTION_CALLS) {
    if (new RegExp(`\\b${fn}"?\\s*\\(`, "i").test(withoutTrailingSemicolon)) {
      throw new Error(
        `The SQL contains a function call forbidden for security reasons ("${fn}(...)") — ` +
          "advisory lock, session setting and file/remote access functions cannot be called " +
          "from explore_sql (TASKS T30, SEC-001/002). Remove that part and run again.",
      );
    }
  }

  // The trailing semicolon may be followed by comments, so locate it in the comment-free text.
  const code = stripped.trimEnd();
  if (!code.endsWith(";")) return trimmed;
  return trimmed.slice(0, code.length - 1) + trimmed.slice(code.length);
}
