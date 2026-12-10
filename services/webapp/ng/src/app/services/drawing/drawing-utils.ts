/** Helpers shared by the drawing tools of the template editor. */

/** The smallest side of a zone, in pixels: smaller is not a usable box. */
export const MIN_ZONE_SIZE = 18;

/** The colour of each kind of zone when the page defines none. */
const DEFAULT_ZONE_COLORS: Record<string, string> = {
  identification: '#006eff',
  questions: '#1eff00',
};

/** The colour of a kind of zone: the --zone-<kind> custom property of the
 *  page (styles.css), which the side panel's swatches use as well, so the
 *  two cannot drift apart. */
export function zoneColor(kind: string): string {
  const value = typeof getComputedStyle === 'function'
    ? getComputedStyle(document.documentElement).getPropertyValue(`--zone-${kind}`).trim()
    : '';
  return value || DEFAULT_ZONE_COLORS[kind] || '#000000';
}

/** A point in the coordinates of the drawing surface.
 *
 *  Taken from the client position and the surface's bounding box: offsetX
 *  is measured from the element under the pointer (a zone, a handle), so a
 *  zone jumped as soon as the pointer crossed one. Events without a client
 *  position (the unit tests) fall back on offsetX/offsetY. */
export function svgPoint(event: MouseEvent, svg: Element): { x: number; y: number } {
  const bounds = svg?.getBoundingClientRect?.();
  if (typeof event.clientX === 'number' && bounds && bounds.width > 0) {
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }
  return { x: event.offsetX, y: event.offsetY };
}

/** `value` kept within [min, max] (min wins when max < min). */
export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

/** Paint a zone: its outline and a light tint of its colour, so it reads as
 *  an area and can be grabbed anywhere inside. */
export function styleZone(rect: Element, id: string): void {
  const color = zoneColor(id);
  rect.setAttribute('id', id);
  rect.setAttribute('stroke', color);
  rect.setAttribute('stroke-width', '3');
  rect.setAttribute('fill', color);
  rect.setAttribute('fill-opacity', '0.08');
}
