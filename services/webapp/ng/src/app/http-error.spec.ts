import { HttpErrorResponse } from '@angular/common/http';
import { failureMessage, failureReason } from './http-error';

describe('failureReason', () => {
  it('gives the reason the server sent, without its "Error:" prefix', () => {
    const error = new HttpErrorResponse({
      status: 400, error: { response: "Error: « notes » n'a pas de colonne Matricule." }});
    expect(failureReason(error)).toBe("« notes » n'a pas de colonne Matricule.");
  });

  it('explains the status when the server sent no reason', () => {
    expect(failureReason(new HttpErrorResponse({ status: 413, error: '<html>' })))
      .toContain('taille maximale');
    expect(failureReason(new HttpErrorResponse({ status: 0 }))).toContain('injoignable');
    expect(failureReason(new HttpErrorResponse({ status: 504 }))).toContain('à temps');
    expect(failureReason(new HttpErrorResponse({ status: 500 }))).toContain('HTTP 500');
  });

  it('gives the message of an error thrown before the request', () => {
    expect(failureReason(new Error('le template choisi est introuvable.')))
      .toBe('le template choisi est introuvable.');
    expect(failureReason('?')).toBeUndefined();
  });
});

describe('failureMessage', () => {
  it('appends the reason when there is one', () => {
    expect(failureMessage('Échec', new Error('pourquoi'))).toBe('Échec : pourquoi');
    expect(failureMessage('Échec', null)).toBe('Échec.');
  });
});
