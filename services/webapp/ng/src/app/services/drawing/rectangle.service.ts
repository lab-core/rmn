import { Injectable } from '@angular/core';
import { MIN_ZONE_SIZE, clamp, styleZone, svgPoint } from './drawing-utils';

/** A zone in percent of the page; null coordinates when it is not drawn. */
export interface ZoneCoords {
  x1: number | null;
  x2: number | null;
  y1: number | null;
  y2: number | null;
}

/** No zone drawn. */
export const noZone = (): ZoneCoords => ({ x1: null, x2: null, y1: null, y2: null });

/** Whether `coords` hold a zone. */
export const isZone = (coords: ZoneCoords | null): boolean => coords != null && coords.x1 != null;

/** The rectangle tool of the template editor: draws the identification and
 *  the questions zones, and keeps both in percent of the page. */
@Injectable({
  providedIn: 'root'
})
export class RectangleService {
  previous_mousex = 0;
  previous_mousey = 0;
  current_mousex = 0;
  current_mousey = 0;

  svgContainer: SVGGraphicsElement;
  svgRect: SVGGraphicsElement;

  isMouseDown = false;

  identificationRectCoords: ZoneCoords = noZone();
  questionsRectCoords: ZoneCoords = noZone();

  init() {
    this.svgContainer = document.querySelector('#svg');
    this.svgContainer.setAttribute('cursor', 'crosshair');
    for (const id of ['identification', 'questions']) {
      document.getElementById(id)?.setAttribute('cursor', 'crosshair');
    }
  }

  resetRects(): void {
    this.questionsRectCoords = noZone();
    this.identificationRectCoords = noZone();
  }

  setIdentificationRectCoords(rectCoords: ZoneCoords): void {
    this.identificationRectCoords = rectCoords;
  }

  setquestionsRectCoords(rectCoords: ZoneCoords): void {
    this.questionsRectCoords = rectCoords;
  }

  getIdentificationRectCoords(): ZoneCoords {
    return this.identificationRectCoords;
  }

  getQuestionsRectCoords(): ZoneCoords {
    return this.questionsRectCoords;
  }

  mouseDown(event: MouseEvent, identification: boolean): void {
    this.isMouseDown = true;
    // the existing zone is removed when the drag actually starts (mouseMove):
    // removing it here made a click without drag persist an empty 0x0 box
    this.svgContainer = document.querySelector('#svg');
    this.svgRect = document.createElementNS('http://www.w3.org/2000/svg', 'rect') as SVGGraphicsElement;
    const p = this.inside(svgPoint(event, this.svgContainer));
    this.previous_mousex = p.x;
    this.previous_mousey = p.y;
  }

  mouseMove(event: MouseEvent, identification: boolean): void {
    if (!this.isMouseDown) {
      return;
    }
    const id = identification ? 'identification' : 'questions';
    const p = this.inside(svgPoint(event, this.svgContainer));
    const width = Math.abs(p.x - this.previous_mousex);
    const height = Math.abs(p.y - this.previous_mousey);
    if (!this.svgRect.isConnected) {
      // a tap moving a pixel or two (a pen, a finger) is not a drawing: the
      // zone in place is kept until the new one has a usable size
      if (width < MIN_ZONE_SIZE || height < MIN_ZONE_SIZE) {
        return;
      }
      // the drag starts: the previous zone of this kind goes
      document.getElementById(id)?.remove();
      styleZone(this.svgRect, id);
      this.svgRect.setAttribute('cursor', 'crosshair');
      this.svgContainer.appendChild(this.svgRect);
    }
    this.current_mousex = p.x;
    this.current_mousey = p.y;
    // any direction: the corner pressed first is not always the top left one
    this.svgRect.setAttribute('x', Math.min(this.previous_mousex, p.x).toString());
    this.svgRect.setAttribute('y', Math.min(this.previous_mousey, p.y).toString());
    this.svgRect.setAttribute('width', width.toString());
    this.svgRect.setAttribute('height', height.toString());
  }

  mouseUp(event: MouseEvent, identification: boolean): void {
    this.isMouseDown = false;
    if (this.drewSomething()) {
      this.store(identification);
    }
  }

  /** The pointer left the page (without pointer capture): the drawing ends
   *  where it is. */
  mouseLeave(event: MouseEvent, identification: boolean): void {
    if (this.isMouseDown && this.drewSomething()) {
      this.store(identification);
    }
    this.isMouseDown = false;
  }

  /** The point kept within the page. */
  private inside(p: { x: number; y: number }): { x: number; y: number } {
    const width = this.svgContainer?.clientWidth;
    const height = this.svgContainer?.clientHeight;
    return {
      x: width ? clamp(p.x, 0, width) : p.x,
      y: height ? clamp(p.y, 0, height) : p.y,
    };
  }

  /** Whether the current drag produced a zone: it is on the page once it
   *  reached the smallest size; shrunk below it since, it is given that size
   *  back (within the page) rather than lost with the zone it replaced. */
  private drewSomething(): boolean {
    if (!this.svgRect || !this.svgRect.isConnected) {
      return false;
    }
    const pageWidth = this.svgContainer.clientWidth || Infinity;
    const pageHeight = this.svgContainer.clientHeight || Infinity;
    const grow = (start: string, size: string, page: number) => {
      if (Number(this.svgRect.getAttribute(size)) < MIN_ZONE_SIZE) {
        const from = clamp(Number(this.svgRect.getAttribute(start)), 0, Math.max(page - MIN_ZONE_SIZE, 0));
        this.svgRect.setAttribute(start, from.toString());
        this.svgRect.setAttribute(size, MIN_ZONE_SIZE.toString());
      }
    };
    grow('x', 'width', pageWidth);
    grow('y', 'height', pageHeight);
    return true;
  }

  /** Keep the drawn box, in percent of the page. */
  private store(identification: boolean): void {
    const coords = toPercent(this.svgRect, this.svgContainer);
    if (identification) {
      this.setIdentificationRectCoords(coords);
    } else {
      this.setquestionsRectCoords(coords);
    }
  }

  /** Draw the stored zones on the page, in pixels of its current size. */
  initExistingRects(): void {
    const svgContainer = document.querySelector('#svg');
    const zones: [string, ZoneCoords][] = [
      ['identification', this.getIdentificationRectCoords()],
      ['questions', this.getQuestionsRectCoords()],
    ];
    for (const [id, coords] of zones) {
      // a zone not drawn (erased, or a template without it) has no box: an
      // empty one got handles at the corner of the page
      if (!isZone(coords)) {
        continue;
      }
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      const w = svgContainer.clientWidth;
      const h = svgContainer.clientHeight;
      rect.setAttribute('x', (coords.x1 / 100 * w).toString());
      rect.setAttribute('y', (coords.y1 / 100 * h).toString());
      rect.setAttribute('width', ((coords.x2 - coords.x1) / 100 * w).toString());
      rect.setAttribute('height', ((coords.y2 - coords.y1) / 100 * h).toString());
      styleZone(rect, id);
      svgContainer.appendChild(rect);
    }
  }
}

/** The box of `rect` in percent of `svg`. */
export function toPercent(rect: Element, svg: Element): ZoneCoords {
  const w = svg.clientWidth;
  const h = svg.clientHeight;
  const x = Number(rect.getAttribute('x'));
  const y = Number(rect.getAttribute('y'));
  return {
    x1: x / w * 100,
    x2: (x + Number(rect.getAttribute('width'))) / w * 100,
    y1: y / h * 100,
    y2: (y + Number(rect.getAttribute('height'))) / h * 100,
  };
}
