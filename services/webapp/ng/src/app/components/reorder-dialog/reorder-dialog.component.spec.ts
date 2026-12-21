import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';

import { ReorderData, ReorderDialogComponent } from './reorder-dialog.component';
import { NotificationService } from 'src/app/services/notification.service';
import { MATERIAL_MODULES, dialogRefSpy, notificationSpy } from '../../testing/helpers';

describe('ReorderDialogComponent', () => {
  let fixture: ComponentFixture<ReorderDialogComponent>;
  let dialogRef: jasmine.SpyObj<MatDialogRef<ReorderDialogComponent>>;
  let notification: jasmine.SpyObj<NotificationService>;

  const data: ReorderData = { details: [
    { label: 'Q1.pdf : 2 page(s)', items: ['La page 1 est la page 2.', 'La page 2 est la page 1.'] },
    { label: 'Q2.pdf : 1 page(s)', items: ['La page 3 est la page 4.'] },
  ] };

  beforeEach(() => {
    dialogRef = dialogRefSpy();
    notification = notificationSpy();
    TestBed.configureTestingModule({
      declarations: [ReorderDialogComponent],
      imports: MATERIAL_MODULES,
      providers: [
        { provide: MatDialogRef, useValue: dialogRef },
        { provide: NotificationService, useValue: notification },
        { provide: MAT_DIALOG_DATA, useValue: data },
      ],
    });
    fixture = TestBed.createComponent(ReorderDialogComponent);
    fixture.detectChanges();
  });

  const click = (selector: string) => (fixture.nativeElement.querySelector(selector) as HTMLButtonElement).click();

  it('lists each shuffled pdf with its pages folded under it', () => {
    const details = fixture.nativeElement.querySelectorAll('details') as NodeListOf<HTMLDetailsElement>;
    expect(details.length).toBe(2);
    expect(details[0].querySelector('summary').textContent.trim()).toBe('Q1.pdf : 2 page(s)');
    expect(details[0].open).toBeFalse();
    expect(Array.from(details[0].querySelectorAll('li')).map((li) => li.textContent.trim()))
      .toEqual(['La page 1 est la page 2.', 'La page 2 est la page 1.']);
    expect(fixture.nativeElement.textContent).toContain('2 PDF ont des pages');
  });

  it('closes with the choice of each button', () => {
    click('.cancel');
    expect(dialogRef.close).toHaveBeenCalledWith('cancel');
    click('.download');
    expect(dialogRef.close).toHaveBeenCalledWith('download');
    click('.import');
    expect(dialogRef.close).toHaveBeenCalledWith('import');
  });

  it('copies the list of problems as text', async () => {
    const write = spyOn(navigator.clipboard, 'writeText').and.resolveTo();
    await fixture.componentInstance.copyProblems();

    expect(write).toHaveBeenCalledWith('Q1.pdf : 2 page(s)\n  - La page 1 est la page 2.\n  - La page 2 est la page 1.\n'
      + 'Q2.pdf : 1 page(s)\n  - La page 3 est la page 4.');
    expect(notification.showSuccess).toHaveBeenCalledWith('Liste des problèmes copiée.', 'Copié');
  });

  it('says so when the list cannot be copied', async () => {
    spyOn(navigator.clipboard, 'writeText').and.rejectWith(new Error('denied'));
    await fixture.componentInstance.copyProblems();

    expect(notification.showError).toHaveBeenCalledWith('Impossible de copier la liste.', 'Erreur');
  });
});
