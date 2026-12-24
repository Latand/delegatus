/* The vocabulary of an order (orders.ts), free of any store so that a tool schema and the panel can load it. */
export const ORDER_SCOPES = ["task", "project", "machine"] as const;
export const ORDER_TERMS = ["task", "date", "changed"] as const;
/** What the order is about. The first four come first wherever orders are cut
    to a bound; `runtime` (engine, model, effort, account) is only a pointer to
    the role table, which holds what applies. */
export const ORDER_SUBJECTS = ["money", "deletion", "publication", "production", "runtime", "other"] as const;
export type OrderScope = typeof ORDER_SCOPES[number];
export type OrderTerm = typeof ORDER_TERMS[number];
export type OrderSubject = typeof ORDER_SUBJECTS[number];

/** One order as an agent or the panel reads it. The project and the message it
    came from stay out: an order for the whole machine is read in every project. */
export interface OrderView {
  id: string; scope: OrderScope; taskId?: string;
  /** The task by its title, for the panel. */
  task?: string;
  term: OrderTerm; until?: string; about: OrderSubject;
  givenAt: string; givenBy: "operator" | "member"; question: string; decision: string; comment?: string; quote?: string;
}
