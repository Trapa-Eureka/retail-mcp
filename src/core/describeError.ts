/**
 * One-line cause of an error for user-facing messages. Node reports a failed connection to a
 * multi-address host (`localhost`, most DB services) as an `AggregateError` whose message is
 * empty, which would otherwise be printed as a blank line.
 */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.message.trim() !== "") return err.message;
  if (err instanceof AggregateError && err.errors.length > 0) {
    return err.errors.map(describeError).join("; ");
  }
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : err.name;
}
