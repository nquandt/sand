/**
 * The handoff library: one SQLite writer and many readers, with Litestream on Azure Blob Storage and a blob lease
 * that selects the writer. Used by the sand control plane (src/control/serve.ts).
 * It knows no service: the sequence is in handoff.ts, the Azure parts in
 * azure.ts.
 */
export * from "./handoff.ts";
export * from "./azure.ts";
