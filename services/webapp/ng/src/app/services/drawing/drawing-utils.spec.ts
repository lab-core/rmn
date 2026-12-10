import { clamp, styleZone, svgPoint, zoneColor } from './drawing-utils';

describe('drawing utils', () => {
  it('places the pointer from the client position and the surface box', () => {
    const svg = document.createElement('div');
    spyOn(svg, 'getBoundingClientRect').and.returnValue(
      { left: 100, top: 50, width: 200, height: 100 } as DOMRect);
    const event = { clientX: 130, clientY: 70, offsetX: 1, offsetY: 2 } as MouseEvent;
    expect(svgPoint(event, svg)).toEqual({ x: 30, y: 20 });
  });

  it('falls back on offsetX/offsetY without a laid-out surface', () => {
    const svg = document.createElement('div');  // not in the page: an empty box
    const event = { clientX: 130, clientY: 70, offsetX: 1, offsetY: 2 } as MouseEvent;
    expect(svgPoint(event, svg)).toEqual({ x: 1, y: 2 });
  });

  it('reads the zone colours from the page, with defaults', () => {
    document.documentElement.style.setProperty('--zone-questions', '#123456');
    try {
      expect(zoneColor('questions')).toBe('#123456');
    } finally {
      document.documentElement.style.removeProperty('--zone-questions');
    }
    expect(zoneColor('unknown-kind')).toBe('#000000');
  });

  it('paints a zone in its colour, tinted', () => {
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    styleZone(rect, 'identification');
    expect(rect.id).toBe('identification');
    expect(rect.getAttribute('fill-opacity')).toBe('0.08');
    expect(rect.getAttribute('stroke')).toBe(rect.getAttribute('fill'));
  });

  it('clamps, the minimum winning over a smaller maximum', () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-1, 0, 10)).toBe(0);
    expect(clamp(5, 8, 3)).toBe(8);
  });
});
