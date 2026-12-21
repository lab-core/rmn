import { ChangeDetectionStrategy, Component, Inject } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { NotificationService } from 'src/app/services/notification.service';

/** A shuffled pdf of an imported zip: its name, and one line per page that moved. */
export interface ReorderDetail {
  label: string;
  items: string[];
}

/** The pdfs of an imported zip whose pages are out of order. */
export interface ReorderData {
  details: ReorderDetail[];
}

/** What the user chose: stop, get the reordered zip to check it, or import it. */
export type ReorderChoice = 'cancel' | 'download' | 'import';

/// @brief Asks what to do with the pdfs of an imported zip whose pages moved.
///
/// Each pdf is listed with its misplaced pages folded under it. The pages
/// can be put back in order and imported at once, or handed back in a zip
/// to check before uploading it again. Closes with a ReorderChoice.
@Component({
  selector: 'app-reorder-dialog',
  templateUrl: './reorder-dialog.component.html',
  styleUrls: ['./reorder-dialog.component.css'],
  changeDetection: ChangeDetectionStrategy.Eager,
  standalone: false,
})
export class ReorderDialogComponent {

  constructor(public dialogRef: MatDialogRef<ReorderDialogComponent, ReorderChoice>,
              private notificationService: NotificationService,
              @Inject(MAT_DIALOG_DATA) public data: ReorderData) { }

  /// @brief The list of problems as plain text, one pdf after the other.
  get problemsText(): string {
    return this.data.details
      .map((detail) => [detail.label, ...detail.items.map((item) => `  - ${item}`)].join('\n'))
      .join('\n');
  }

  /// @brief Copies the list of problems, to send it to the grader for instance.
  async copyProblems(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.problemsText);
      this.notificationService.showSuccess('Liste des problèmes copiée.', 'Copié');
    } catch {
      this.notificationService.showError('Impossible de copier la liste.', 'Erreur');
    }
  }

  /// @brief Closes the dialog with the user's choice.
  ///
  /// @param choice What to do with the shuffled pdfs.
  close(choice: ReorderChoice): void {
    this.dialogRef.close(choice);
  }
}
