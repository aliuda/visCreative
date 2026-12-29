/** The part of the canvas no host panel covers: `.vis-canvas-visible`, which follows --vis-dock-inset. It resizes when a panel does. */
export const visibleArea = (canvas: Element): Element => canvas.parentElement?.querySelector(':scope > .vis-canvas-visible') ?? canvas
