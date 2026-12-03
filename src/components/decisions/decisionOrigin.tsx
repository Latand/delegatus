"use client";

import { createContext, useContext } from "react";

/*
 * Where a form comes from, for a list that holds every project's forms (the
 * Legatus column, docs/design/legatus/build-plan.md slice 4). Inside it each
 * row and each open form names its author and «project · machine» on its
 * own line; a project's own column, which holds one project, provides none
 * and stays as it was.
 */
export interface DecisionOrigin {
  /** The display name of a canonical project key. */
  projectName: (project: string) => string;
}

const DecisionOriginContext = createContext<DecisionOrigin | null>(null);

export const DecisionOriginProvider = DecisionOriginContext.Provider;

export function useDecisionOrigin(): DecisionOrigin | null {
  return useContext(DecisionOriginContext);
}
