import { Injectable } from '@angular/core';
import { MIN_ZONE_SIZE, clamp, svgPoint, zoneColor } from './drawing-utils';
import { RectangleService, toPercent } from './rectangle.service';

/** The sides each handle moves. The four in the middle of the sides keep
 *  their historical ids (circleX1: top, circleX2: bottom, circleY1: left,
 *  circleY2: right); the corners move two sides at once. */
const HANDLES: Record<string, { top?: true; bottom?: true; left?: true; right?: true; cursor: string }> = {
  circleX1: { top: true, cursor: 'ns-resize' },
  circleX2: { bottom: true, cursor: 'ns-resize' },
  circleY1: { left: true, cursor: 'ew-resize' },
  circleY2: { right: true, cursor: 'ew-resize' },
  circleNW: { top: true, left: true, cursor: 'nwse-resize' },
  circleSE: { bottom: true, right: true, cursor: 'nwse-resize' },
  circleNE: { top: true, right: true, cursor: 'nesw-resize' },
  circleSW: { bottom: true, left: true, cursor: 'nesw-resize' },
};

interface Box { x: number; y: number; width: number; height: number; }

/** The selection tool of the template editor: moves a zone, or resizes it
 *  from the handles on its sides and corners, always within the page. */
@Injectable({
  providedIn: 'root'
})
export class SelectionService {
  svgContainer: SVGGraphicsElement;
  selectedRect: SVGGraphicsElement;

  selectedCircle: SVGGraphicsElement;

  rectOffsetX: number;
  rectOffsetY: number;

  constructor(private rectangleService: RectangleService) { }

  init() {
    this.svgContainer = document.querySelector('#svg');
    this.svgContainer.setAttribute('cursor', 'default');

    this.selectedRect = null;
    this.selectedCircle = null;

    this.deleteControlPoints();
    for (const id of ['identification', 'questions']) {
      const rect = document.getElementById(id);
      if (rect !== null) {
        rect.setAttribute('cursor', 'grab');
        this.createControlPoints(rect, id);
      }
    }
  }

  mouseDown(event: MouseEvent): void {
    const selectedElement = event.target as SVGGraphicsElement;
    if (selectedElement.tagName === 'rect') {
      this.selectedRect = selectedElement;
      this.selectedRect.setAttribute('cursor', 'grabbing');
      const p = svgPoint(event, this.svgContainer);
      const box = this.box(this.selectedRect);
      this.rectOffsetX = p.x - box.x;
      this.rectOffsetY = p.y - box.y;
    } else if (selectedElement.tagName === 'circle') {
      this.selectedCircle = selectedElement;
      const assignedRect = this.selectedCircle.getAttribute('id').split('-')[0];
      this.selectedRect = document.getElementById(assignedRect) as unknown as SVGGraphicsElement;
    }
  }

  mouseMove(event: MouseEvent): void {
    if (this.selectedRect && this.selectedCircle == null) {
      event.preventDefault();
      const p = svgPoint(event, this.svgContainer);
      const box = this.box(this.selectedRect);
      // within the page while it moves, not only once dropped
      box.x = this.fit(p.x - this.rectOffsetX, this.svgContainer.clientWidth - box.width);
      box.y = this.fit(p.y - this.rectOffsetY, this.svgContainer.clientHeight - box.height);
      this.setBox(this.selectedRect, box);
    } else if (this.selectedCircle && this.selectedRect) {
      this.scaleControlPoints(event);
    }
  }

  mouseUp(event: MouseEvent): void {
    if (!this.selectedRect) {
      return;  // a click on the empty svg selects nothing
    }
    this.selectedRect.setAttribute('cursor', 'grab');
    this.checkForOutOfBounds();
    this.updatedRectCoords();
    this.selectedRect = null;
    this.selectedCircle = null;
  }

  mouseLeave(event: MouseEvent): void {
    if (this.selectedRect) {
      this.selectedRect.setAttribute('cursor', 'grab');
      this.checkForOutOfBounds();
      this.updatedRectCoords();
    }
    this.selectedRect = null;
    this.selectedCircle = null;
  }

  /** A handle on each side and each corner of `rectangle`. */
  createControlPoints(rectangle: Element, type: string) {
    for (const [name, handle] of Object.entries(HANDLES)) {
      const svgCircle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      svgCircle.setAttribute('id', `${type}-${name}`);
      svgCircle.setAttribute('r', '6');
      svgCircle.setAttribute('stroke', zoneColor(type));
      svgCircle.setAttribute('stroke-width', '2');
      svgCircle.setAttribute('fill', '#ffffff');
      svgCircle.setAttribute('cursor', handle.cursor);
      this.svgContainer.appendChild(svgCircle);
    }
    this.placeHandles(rectangle);
  }

  /** Resize the selected zone from the handle held: the sides it moves
   *  follow the pointer, within the page, and stop at the smallest size. */
  scaleControlPoints(event: MouseEvent) {
    const name = this.selectedCircle.getAttribute('id').split('-')[1];
    const handle = HANDLES[name];
    if (!handle) {
      return;
    }
    const p = svgPoint(event, this.svgContainer);
    const b = this.box(this.selectedRect);
    let [x1, y1, x2, y2] = [b.x, b.y, b.x + b.width, b.y + b.height];
    const width = this.svgContainer.clientWidth || Infinity;
    const height = this.svgContainer.clientHeight || Infinity;
    // the side held follows the pointer within the page, at the smallest
    // size from the other side; near the page's edge the other side gives
    // way, so the zone never leaves the page
    if (handle.top) {
      y1 = clamp(p.y, 0, Math.max(y2 - MIN_ZONE_SIZE, 0));
      y2 = Math.max(y2, Math.min(y1 + MIN_ZONE_SIZE, height));
    }
    if (handle.bottom) {
      y2 = clamp(p.y, Math.min(y1 + MIN_ZONE_SIZE, height), height);
      y1 = Math.min(y1, Math.max(y2 - MIN_ZONE_SIZE, 0));
    }
    if (handle.left) {
      x1 = clamp(p.x, 0, Math.max(x2 - MIN_ZONE_SIZE, 0));
      x2 = Math.max(x2, Math.min(x1 + MIN_ZONE_SIZE, width));
    }
    if (handle.right) {
      x2 = clamp(p.x, Math.min(x1 + MIN_ZONE_SIZE, width), width);
      x1 = Math.min(x1, Math.max(x2 - MIN_ZONE_SIZE, 0));
    }
    this.setBox(this.selectedRect, { x: x1, y: y1, width: x2 - x1, height: y2 - y1 });
    this.updatedRectCoords();
  }

  deleteControlPoints() {
    for (const type of ['identification', 'questions']) {
      for (const name of Object.keys(HANDLES)) {
        document.getElementById(`${type}-${name}`)?.remove();
      }
    }
  }

  updatedRectCoords() {
    const coords = toPercent(this.selectedRect, this.svgContainer);
    if (this.selectedRect.getAttribute('id') === 'identification') {
      this.rectangleService.setIdentificationRectCoords(coords);
    } else {
      this.rectangleService.setquestionsRectCoords(coords);
    }
  }

  /** Keep the selected box inside the container: clamp each axis once (the
   *  previous version recursed until every side fitted and never returned for
   *  a box wider or taller than the container). */
  checkForOutOfBounds() {
    const box = this.box(this.selectedRect);
    box.x = this.fit(box.x, this.svgContainer.clientWidth - box.width);
    box.y = this.fit(box.y, this.svgContainer.clientHeight - box.height);
    this.setBox(this.selectedRect, box);
  }

  /** `value` within [0, max]; 0 when the box is bigger than the page. */
  private fit(value: number, max: number): number {
    return clamp(value, 0, Math.max(max, 0));
  }

  private box(rect: Element): Box {
    return {
      x: Number(rect.getAttribute('x')),
      y: Number(rect.getAttribute('y')),
      width: Number(rect.getAttribute('width')),
      height: Number(rect.getAttribute('height')),
    };
  }

  /** Set the box of `rect` and bring its handles along. */
  private setBox(rect: Element, box: Box): void {
    rect.setAttribute('x', box.x.toString());
    rect.setAttribute('y', box.y.toString());
    rect.setAttribute('width', box.width.toString());
    rect.setAttribute('height', box.height.toString());
    this.placeHandles(rect);
  }

  private placeHandles(rect: Element): void {
    const type = rect.getAttribute('id');
    const { x, y, width, height } = this.box(rect);
    const xs = { left: x, center: x + width / 2, right: x + width };
    const ys = { top: y, middle: y + height / 2, bottom: y + height };
    const at: Record<string, [number, number]> = {
      circleX1: [xs.center, ys.top],
      circleX2: [xs.center, ys.bottom],
      circleY1: [xs.left, ys.middle],
      circleY2: [xs.right, ys.middle],
      circleNW: [xs.left, ys.top],
      circleNE: [xs.right, ys.top],
      circleSW: [xs.left, ys.bottom],
      circleSE: [xs.right, ys.bottom],
    };
    for (const [name, [cx, cy]] of Object.entries(at)) {
      const circle = document.getElementById(`${type}-${name}`);
      circle?.setAttribute('cx', cx.toString());
      circle?.setAttribute('cy', cy.toString());
    }
  }
}
