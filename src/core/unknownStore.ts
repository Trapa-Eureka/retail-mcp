/** How many ids the error lists before it only counts the rest. */
const MAX_LISTED_IDS = 30;

/**
 * Error message for a store_id that does not exist, shared by the MCP query tools and the reorder
 * report. It lists the registered ids, because no tool returns them on their own.
 */
export function unknownStoreMessage(storeId: string, stores: readonly { id: string }[]): string {
  const head = `Unknown store_id: "${storeId}".`;
  if (stores.length === 0) {
    return `${head} No stores are registered yet — load data first (inventory file scan or sync).`;
  }
  const listed = stores
    .slice(0, MAX_LISTED_IDS)
    .map((s) => JSON.stringify(s.id))
    .join(", ");
  const rest = stores.length - MAX_LISTED_IDS;
  return `${head} Registered store ids: ${listed}${rest > 0 ? ` (and ${rest} more)` : ""}.`;
}
