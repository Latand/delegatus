// Approved 2026-12-24 for Git author and committer fields only.
// SHA-256 of the raw UTF-8 name, NUL and address, in that order.
export const approvedIdentity = {
  length: 62,
  sha256: "c2aa938d6759e73ff84228e4210db2c87c4590791798a5ed7e91a32d2cc61434",
  // Compacting the synthetic trailer joins the name to the first digit
  // of the mailbox. Pin just that existing catalog collision.
  collision: { length: 13, sha256: "27385f1e678dc862575b9cfeba9a06f5cf09b79d7cc02121085d8f03b9ee9645" },
} as const;
