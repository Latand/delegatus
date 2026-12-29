import type { ComponentLanguage } from "@/lib/visual/componentSpans";

/**
 * The height a component's row keeps while its block is open, loading or
 * queued. A chart draws at exactly this height: its plot takes what its title
 * and legend leave. The cards and a diagram take their content's height
 * once drawn; a diagram's is estimated from its source first
 * (`estimateDiagramHeight`).
 */
export const RESERVED_HEIGHT: Record<ComponentLanguage, number> = { chart: 300, mermaid: 242, timeline: 160, metrics: 96, compare: 160 };
