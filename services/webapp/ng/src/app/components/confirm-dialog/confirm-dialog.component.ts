import { Component, ChangeDetectionStrategy, Inject } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';

/** A part of the question the user can unfold: a label, and the lines it hides. */
export interface ConfirmDetail {
  label: string;
  items: string[];
}

/** What a confirmation asks; `danger` colours the confirm button as a deletion,
 *  and `details` lists what the question is about, each part folded. */
export interface ConfirmData {
  title: string;
  message: string;
  confirm?: string;
  danger?: boolean;
  details?: ConfirmDetail[];
}

/** A yes/no question; closes with true when confirmed. */
@Component({
    selector: 'app-confirm-dialog',
    templateUrl: './confirm-dialog.component.html',
    styleUrls: ['./confirm-dialog.component.css'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class ConfirmDialogComponent {

  constructor(public dialogRef: MatDialogRef<ConfirmDialogComponent>,
              @Inject(MAT_DIALOG_DATA) public data: ConfirmData) { }
}
