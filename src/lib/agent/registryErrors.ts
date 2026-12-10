/** Shared refusal text kept outside registry.ts to avoid loading the registry
 * from small pipeline recovery readers. */
export const REGISTRY_WRITER_BUSY = "the delivery record's write lock is held by another writer";
