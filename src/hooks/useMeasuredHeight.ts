"use client";

import { useLayoutEffect, useState } from "react";

/** The rendered height of a block whose content decides it, in whole px; 0
    while there is none. Read once before the first paint and then as it
    changes. */
export function useMeasuredHeight(node: HTMLElement | null): number {
  const [measured, setMeasured] = useState<{ node: HTMLElement | null; height: number }>({ node: null, height: 0 });
  useLayoutEffect(() => {
    if (!node || typeof ResizeObserver === "undefined") return;
    const read = () => {
      const height = Math.ceil(node.getBoundingClientRect().height);
      setMeasured((previous) => (previous.node === node && previous.height === height ? previous : { node, height }));
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return measured.node === node ? measured.height : 0;
}
