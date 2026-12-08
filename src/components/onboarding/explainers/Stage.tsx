"use client";

import { useLayoutEffect, useRef } from "react";

import type { Scene } from "./scene";
import { Layer } from "./stageItems";
import { animateLayer } from "./stageMotion";

/**
 * The stage: draws a slide's final picture and plays its movement into it,
 * from where the slide before it ended. It follows the page's theme: the
 * film's dark screen in the dark theme, a light one in the light theme (design
 * §8.1). Its words reach a screen reader through the player's caption, so the
 * picture is hidden from it.
 *
 * `move` names the slide and the take; `slideKey` adds the size. A stage that
 * only changes its size (a phone turned, a scrollbar appearing) draws the same
 * picture again without replaying it. `rest` says no show has been started: a
 * stage that mounts then stands on its final picture.
 */
export function Stage({ scene, before, width, scale, motion, rest, move, slideKey, onSettled }: {
  scene: Scene; before: Scene | null; width: number; scale: number; motion: boolean; rest: boolean; move: string; slideKey: string; onSettled: (key: string) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const played = useRef<string | null>(null);
  useLayoutEffect(() => {
    const whole = played.current === move || (played.current === null && rest);
    played.current = move;
    const node = root.current!;
    /* CSS transitions (the quiet tone returning on the closing map) keep running; only the movement restarts. */
    const mine = () => typeof node.getAnimations !== "function" ? [] : node.getAnimations({ subtree: true }).filter((animation) => !(animation instanceof CSSTransition) && !(animation instanceof CSSAnimation));
    for (const animation of mine()) animation.cancel();
    /* Reduced motion, also when it is switched on inside a movement: the slide stands on its final picture. */
    if (!motion) { onSettled(slideKey); return; }
    let live = true;
    void animateLayer(node, scene, before).then(() => { if (live) onSettled(slideKey); });
    if (whole) for (const animation of mine()) animation.finish();
    return () => { live = false; };
  }, [scene, before, rest, move, slideKey, motion, onSettled]);
  return (
    <div className="mx-auto overflow-hidden rounded-[8px]" style={{ width: width * scale, height: scene.h * scale }}>
      <div ref={root} data-xp-stage="" data-xp-still={motion ? undefined : ""} aria-hidden
        className="xp-stage relative origin-top-left overflow-hidden" style={{ width, height: scene.h, ...(scale === 1 ? {} : { transform: `scale(${scale})` }) }}>
        <Layer scene={scene} width={width} motion={motion} />
      </div>
    </div>
  );
}
