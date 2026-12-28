/* How a DOM test reaches what a card offers: its ⋯ (`GroupMenu`), with every
   folded section tried on the way, and the lane menu and the links that stand
   in the technical details. Takes the suite's own `click`, so react-dom loads
   only after the suite has set its globals up. */
type Click = (element: Element | null | undefined) => void;

const words = (item: Element) => (item.querySelector(".gm-label") ?? item.querySelector(".lbl"))?.firstChild?.textContent ?? item.querySelector(".cm-cap")?.textContent ?? item.getAttribute("aria-label") ?? null;
const rows = (host: Element) => [...host.querySelectorAll<HTMLElement>('.gm [role^="menuitem"], .menu [role^="menuitem"]')];

export function cardMenuDom(click: Click) {
  /** A row of the open menu by its name; a section of a card's ⋯ that hides it is unfolded. */
  const menuItem = (host: Element, label: string): HTMLElement | null => {
    const find = () => rows(host).find((item) => words(item) === label || item.getAttribute("aria-label") === label) ?? null;
    const closed = [...host.querySelectorAll<HTMLElement>('.gm [aria-expanded="false"]')].map((item) => item.dataset.menuRow);
    let found = find();
    for (const id of closed) {
      if (found) break;
      click(host.querySelector(`.gm [data-menu-row="${id}"]`));
      found = find();
    }
    return found;
  };
  /** Every row the open menu shows: its name, whether it is refused, and what it says about itself. */
  const menuLabels = (host: Element) => rows(host).map((item) => [words(item), item.getAttribute("aria-disabled") === "true", item.querySelector(".why")?.textContent ?? item.getAttribute("title")] as const);
  const openTechnical = (card: Element) => { if (!card.querySelector("[data-technical-toggle][aria-expanded=\"true\"]")) click(card.querySelector("[data-technical-toggle]")); };
  /** Opens the ⋯ of one of the card's pipelines. */
  const openLaneMenu = (card: Element, pipelineId?: string) => {
    openTechnical(card);
    click(card.querySelector(pipelineId ? `[data-lane-menu="${pipelineId}"]` : "[data-lane-menu]"));
  };
  /** Opens the Stages sheet the way the operator does: the card's ⋯, «Open stages». */
  const openStages = (host: Element, card: Element) => {
    click(card.querySelector("[data-menu]"));
    click(host.querySelector('.gm [data-menu-row="stages"]'));
  };
  /** A stage of the card's chain or list that opens its agent. */
  const stage = (card: Element, id: string) => card.querySelector<HTMLElement>(`button[data-stage="${id}"]`);
  return { menuItem, menuLabels, openTechnical, openLaneMenu, openStages, stage };
}
