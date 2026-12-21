import { Component, Inject, ChangeDetectionStrategy } from '@angular/core';
import { HttpClient, HttpEvent, HttpEventType } from '@angular/common/http';
import { MatDialog, MatDialogRef, MAT_DIALOG_DATA } from '@angular/material/dialog';
import { firstValueFrom } from 'rxjs';
import { NotificationService } from 'src/app/services/notification.service';
import { UserService } from 'src/app/services/user.service';
import { DocumentsService, PDFSource } from 'src/app/services/documents.service';
import { SERVER_URL } from 'src/app/utils';
import { OfflineCopy } from 'src/app/services/offline-db';
import {
  PDFDocument, PDFArray, PDFDict, PDFFont, PDFHexString, PDFName, PDFNumber, PDFPage, PDFRef, PDFString, rgb,
  StandardFonts,
} from 'pdf-lib';
import { saveAs } from 'file-saver';
import { csvLines, detectSeparator, splitCsvLine } from 'src/app/csv';
import { dropUnreachableObjectStreams } from 'src/app/stale-object-streams';
import { annotationsByPage, annotationsByPageWithPdfjs, readingDifference } from 'src/app/pdf-reading-check';
import JSZip from 'jszip';

import { DocumentStatus } from '../../generated/rmn-contracts';
import { ReorderChoice, ReorderDetail, ReorderDialogComponent } from '../reorder-dialog/reorder-dialog.component';

/** The text addAnnotation stamps on every page of an export, number aside. */
const MARKER_CONTENTS = /^Page(\d+) - NE PAS TOUCHER!$/;

/** Author addAnnotation signs the markers with. */
const MARKER_AUTHOR = 'RMN';

/** The `NM` addPageStamp gives the visible page number, number aside. */
const PAGE_STAMP_NAME = 'RMN-page-';

/** The text of the visible page number, when an editor dropped its `NM`. */
const PAGE_STAMP_CONTENTS = /^Page \d+$/;

/** Size of the visible page number, in points. */
const PAGE_STAMP_FONT_SIZE = 9;

/** The Print flag of an annotation. */
const PAGE_STAMP_PRINT = 4;

/** Annotation flags of the visible page number: Print, ReadOnly and Locked, so
 *  that it is printed and a grader cannot move or delete it by mistake. */
const PAGE_STAMP_FLAGS = PAGE_STAMP_PRINT | 64 | 128;

/** Pages named in the warning about markers signed by someone else. */
const RENAMED_MARKERS_LISTED = 5;

/** A pdf string as pdf-lib reads it: a file written again by another tool can
 *  carry it in hexadecimal, another class that decodes to the same text. */
function decodedText(value: unknown): string | undefined {
  return value instanceof PDFString || value instanceof PDFHexString ? value.decodeText() : undefined;
}


export interface DialogData {
  jobId: string;
  index: string;
  jobName: string;
  nPagesPerQuestion: Map<string, number>;
  nMaxPointsPerQuestion: Map<string, number>;
  bonusEnabledMap: Map<string, boolean>;
  // the copies of the question being corrected: what the download exports
  examsList: Array<any>;
  // every copy of the task. A zip sent back may carry several questions --
  // whichever ones were exported -- so matching its pages and its csv to
  // copies cannot be limited to the question that happens to be selected.
  allExamsList: Array<any>;
  offlineCopies: Map<number, OfflineCopy>;
}

@Component({
    selector: 'pdf-management-dialog',
    templateUrl: './pdf-management-dialog.component.html',
    styleUrls: ['./pdf-management-dialog.component.css'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class PdfManagementDialogComponent {

  processing: boolean = false;
  // Reading the grades off the pages is the point of sending them back, so it
  // is on by default; a grade supplied in the csv still wins for its own copy.
  readGrades: boolean = true;

  percentageDone: number = 0;
  info: string = "";

  // default max copies per pdf value
  maxCopiesPerPdf: number = 40;

  setmaxCopies(event: any) {
    this.maxCopiesPerPdf = event.target.valueAsNumber;
  }

  csvSeparator: string = ",";

  setCsvSeparator(event: any) {
    this.csvSeparator = event.target.value;
  }

  constructor(public dialogRef: MatDialogRef<PdfManagementDialogComponent>,
              private http: HttpClient,
              private userService: UserService,
              private docService: DocumentsService,
              private notificationService: NotificationService,
              private dialog: MatDialog,
              @Inject(MAT_DIALOG_DATA) public data: DialogData) {
  }

  /// Write the grades read from the csv onto the copies they belong to.
  ///
  /// Every copy of the task is searched, not only the question being
  /// corrected: the csv covers whatever the zip carries. A negative grade or
  /// one above the question's maximum goes back to validation; an unknown
  /// maximum refuses nothing (it used to send every imported grade back with
  /// one blanket error).
  applyImportedGrades(grades: { [docIndex: string]: number }) {
    const suspicious: number[] = [];
    const unknown: string[] = [];
    for (const docIndex of Object.keys(grades)) {
      const docIdx = parseInt(docIndex, 10);
      const exam = this.data.allExamsList.find((e) => {
        return e.document_index === docIdx;
      });
      if (!exam) {
        unknown.push(docIndex);
        continue;
      }
      exam.grade = grades[docIndex];
      const total = this.data.nMaxPointsPerQuestion.get(exam.question);
      if (exam.grade < 0 || (total !== undefined && exam.grade > total + 1e-3)) {
        suspicious.push(docIdx);
        exam.status = DocumentStatus.TO_VALIDATE;
      } else {
        exam.status = DocumentStatus.VALIDATED;
      }
    }
    if (unknown.length > 0) {
      this.notificationService.showWarning(`Aucune copie pour les index ${unknown.join(', ')} du csv.`, 'Attention');
    }
    if (suspicious.length > 0) {
      this.notificationService.showError(
        `Les notes des copies ${suspicious.join(', ')} sont négatives ou dépassent le maximum: elles restent à valider.`, 'Erreur');
    }
  }

  /// Tell the teacher which questions of the upload were not written.
  ///
  /// A link scoped to one question may carry copies of others -- the export
  /// puts the whole task in one zip -- and the server drops them. It used to
  /// do so in silence, so the upload looked as if it had worked in full.
  reportSkippedQuestions(body: any) {
    const skipped: string[] = body?.skipped_questions || [];
    if (skipped.length > 0) {
      this.notificationService.showWarning(
        `${skipped.join(', ')} n'${skipped.length > 1 ? 'ont' : 'a'} pas été `
        + `remplacée${skipped.length > 1 ? 's' : ''} : vous n'avez pas accès `
        + `à ${skipped.length > 1 ? 'ces questions' : 'cette question'}.`,
        'Attention');
    }
  }

  /// The copies a question's pages are split back into.
  ///
  /// A link scoped to one question only ever lists that question's copies,
  /// so another question in the zip has nowhere to go. Its pages used to be
  /// dropped here without a word -- and since they never reached the server,
  /// the server had nothing to refuse and said nothing either.
  ///
  /// Only used when the zip has no csv saying which copies it holds: the
  /// copies of a deleted student are left out, as the export leaves them out.
  copiesOfQuestion(questionIndex: string): Array<any> {
    const copies = this.data.allExamsList.filter(
      (exam) => exam.question === questionIndex && !exam.copy_deleted);
    if (copies.length === 0) {
      this.notificationService.showWarning(
        `${questionIndex} a été ignorée : aucune copie de cette question n'est `
        + `accessible depuis ce lien.`, 'Attention');
    }
    return copies;
  }

  /// The copies of a question in the order of its pages in the zip, as the
  /// csv of the export lists them (its Fichier and Index columns).
  ///
  /// Matching by position over the copies listed now gave the pages of one
  /// student to another as soon as the list differed from the exported one:
  /// an export filtered by group, a copy deleted or added since. The csv says
  /// which copy each batch holds, deleted ones included (their grades are
  /// kept for a restore).
  ///
  /// @param pdfFiles The question's batches (Q1.pdf, Q1_1.pdf...), in order.
  /// @param csvOrder The copy indices of each batch, by batch name.
  /// @return The copies and the indices the task does not know (empty when
  ///     all are found), or null when the csv does not cover every batch.
  copiesInZipOrder(pdfFiles: string[], csvOrder: { [pdfName: string]: number[] }):
      { copies: DialogData['allExamsList'], unknown: number[] } | null {
    const indices: number[] = [];
    for (const pdfFile of pdfFiles) {
      const order = csvOrder[pdfFile.split('/').pop()];
      if (!order) {
        return null;
      }
      indices.push(...order);
    }
    const copies = indices.map((index) =>
      this.data.allExamsList.find((exam) => exam.document_index === index));
    const unknown = indices.filter((_, k) => copies[k] === undefined);
    return { copies, unknown };
  }

  async downloadAllFilesAsZip() {
    this.notificationService.showInfo('Téléchargement des copies en cours...', 'Information');
    const zip = new JSZip();
    const mergedDocs: { [key: string]: PDFDocument[] } = {};
    const rows: { [key: string]: string[][] } = {};

    this.percentageDone = 0;
    this.processing = true;
    this.info = "Downloading and Merging";
    let i = 0;
    for (const exam of this.data.examsList) {
      if (exam["status"] !== DocumentStatus.NOT_READY) {
        let pdfFileSrc;
        if (exam["offline"]) {
          pdfFileSrc = this.data.offlineCopies.get(exam["document_index"])?.file64 ||
            this.docService.getAvailablePdfSource(this.data.jobId, exam["document_index"])?.url;
          if (!pdfFileSrc) {
            this.notificationService.showError(`Copie ${exam["document_index"]} introuvable hors ligne.`, 'Erreur');
            this.processing = false;
            return;
          }
        } else {
          // fetch latest pdf file
          pdfFileSrc = (await this.docService.getPdfSource(this.data.jobId, exam["document_index"], false, undefined, -1)).url;
        }

        const pdfBuffer = await fetch(pdfFileSrc).then(r => r.arrayBuffer());
        const pdfDoc = await PDFDocument.load(pdfBuffer);
        const fileName = exam["filename"];
        const question = exam["question"];

        if (!mergedDocs[question]) {
          mergedDocs[question] = [await PDFDocument.create()];
        }

        let cDoc = mergedDocs[question].at(-1);
        if (cDoc.getPageCount() >= this.maxCopiesPerPdf * pdfDoc.getPageCount()) {
          cDoc = await PDFDocument.create();
          mergedDocs[question].push(cDoc);
        }

        if (!rows[question]) {
          rows[question] = [["Fichier", "Index", "Note"]];
        }
        const i = mergedDocs[question].length - 1;
        rows[question].push([`${question}${i > 0 ? `_${i}` : ''}.pdf`,
          exam.document_index,
          exam.grade !== undefined ? exam.grade : '']);
        await this.addCopyIndex(pdfDoc, exam.document_index);

        const copiedPages = await cDoc.copyPages(pdfDoc, pdfDoc.getPageIndices());
        for (const page of copiedPages) {
          cDoc.addPage(page);
          this.addAnnotation(cDoc, cDoc.getPageCount() - 1);
          await this.addPageStamp(cDoc, cDoc.getPageCount() - 1);
        }
      }
      i++;
      this.percentageDone = Math.round(100 * i / this.data.examsList.length);
    }

    for (const question of Object.keys(mergedDocs)) {
      for (let i = 0; i < mergedDocs[question].length; i++) {
        const doc = mergedDocs[question][i];
        if (doc.getPageCount() > 0) {
          const pdfFileName = `${question}${i > 0 ? `_${i}` : ''}.pdf`;
          doc.setSubject(pdfFileName);
          const mergedPdfBytes = await doc.save();
          const blob = new Blob([mergedPdfBytes as Uint8Array<ArrayBuffer>], {type: 'application/pdf'});
          zip.file(`${question}/${pdfFileName}`, blob);
        }
      }
    }

    for (const question of Object.keys(rows)) {
      let csvContent = "";
      rows[question].forEach((rowArray) => {
        const row = rowArray.join(this.csvSeparator);
        csvContent += row + "\r\n";
      });
      zip.file(`${question}/notes.csv`, csvContent);
    }

    const zipName = this.data.index && this.data.index !== "Tout sélectionner"
      ? `${this.data.jobName}_Q${this.data.index}.zip`
      : `${this.data.jobName}.zip`;

    // the success toast and the close used to run before the zip existed
    try {
      const content = await zip.generateAsync({type: 'blob'});
      saveAs(content, zipName);
    } catch (error) {
      console.error(error);
      this.notificationService.showError('La création du zip a échoué.', 'Erreur');
      this.processing = false;
      return;
    }

    this.processing = false;
    this.notificationService.showSuccess('Téléchargement terminé!', 'Success');
    this.dialogRef.close({hasDownloadedZip: true});
  }

  async addCopyIndex(pdfDoc, index, pageNumber = 0) {
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const fontSize = 12;
    const text = `Copie ${index}`;
    const textWidth = font.widthOfTextAtSize(text, fontSize);

    const page = pdfDoc.getPages()[pageNumber];
    const {width, height} = page.getSize();
    page.drawText(text, {
      x: width - textWidth - 5, // 20px right margin
      y: height - fontSize - 5, // 20px top margin
      size: fontSize,
      font,
      color: rgb(0.8, 0, 0), // dark red
    });
  }

  async hideCopyIndex(pdfDoc, pageNumber) {
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const fontSize = 12;
    const text = `Copie 1000`;
    const textWidth = font.widthOfTextAtSize(text, fontSize);
    const page = pdfDoc.getPages()[pageNumber];
    const {width, height} = page.getSize();
    page.drawRectangle({
      x: width - textWidth - 10, // match the original drawText x
      y: height - fontSize - 10, // match the original y
      width: textWidth + 10, // make sure it covers the text
      height: fontSize + 10,
      color: rgb(1, 1, 1), // white
    });
  }

  addAnnotation(pdfDoc, pageNumber) {
    // Create a PDFArray for Rect manually
    const rectArray = PDFArray.withContext(pdfDoc.context);
    rectArray.push(PDFNumber.of(0));
    rectArray.push(PDFNumber.of(0));
    rectArray.push(PDFNumber.of(0));
    rectArray.push(PDFNumber.of(0));

    // Create a PDFArray for the RGB color (red)
    const colorArray = PDFArray.withContext(pdfDoc.context);
    colorArray.push(PDFNumber.of(1)); // R
    colorArray.push(PDFNumber.of(0)); // G
    colorArray.push(PDFNumber.of(0)); // B

    // the marker is numbered from 1, as the pages are shown to the user
    const markerNumber = pageNumber + 1;
    const textAnnotation = pdfDoc.context.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Text'),
      Rect: rectArray, // Position (x1, y1, x2, y2)
      Contents: PDFString.of(`Page${markerNumber} - NE PAS TOUCHER!`),
      Name: PDFString.of(`Page${markerNumber}`),
      T: PDFString.of('RMN'),
      C: colorArray, // RGB color for the icon (red)
      Open: false,
    });
    this.appendAnnotation(pdfDoc.getPages()[pageNumber], pdfDoc.context.register(textAnnotation));
  }

  /// @brief Adds an annotation to the annotations of a page.
  ///
  /// @param page Page to annotate.
  /// @param annotationRef Reference of the annotation, registered in the
  ///   context of the page's document.
  appendAnnotation(page: PDFPage, annotationRef: PDFRef): void {
    const existingAnnots = page.node.lookup(PDFName.of('Annots'));
    if (existingAnnots instanceof PDFArray) {
      existingAnnots.push(annotationRef);
    } else {
      page.node.set(PDFName.of('Annots'), page.doc.context.obj([annotationRef]));
    }
  }

  /// @brief Helvetica of a document, embedded once for all its page stamps.
  private stampFonts = new WeakMap<PDFDocument, Promise<PDFFont>>();

  /// @brief Shows the number of a page on the page itself.
  ///
  /// The marker added by addAnnotation carries the same number but stays
  /// hidden until it is clicked. This one is a FreeText annotation in the
  /// bottom-right corner, away from the "Copie N" of addCopyIndex. It is an
  /// annotation rather than text drawn in the page so that the import can
  /// simply remove it, without painting over whatever lies underneath.
  ///
  /// @param pdfDoc Document being exported.
  /// @param pageNumber Index of the page, numbered from 0.
  async addPageStamp(pdfDoc: PDFDocument, pageNumber: number): Promise<void> {
    if (!this.stampFonts.has(pdfDoc)) {
      this.stampFonts.set(pdfDoc, pdfDoc.embedFont(StandardFonts.Helvetica));
    }
    const font = await this.stampFonts.get(pdfDoc);
    const markerNumber = pageNumber + 1;  // the same number as the marker
    const text = `Page ${markerNumber}`;
    const margin = 2;
    const width = font.widthOfTextAtSize(text, PAGE_STAMP_FONT_SIZE) + 2 * margin;
    const height = PAGE_STAMP_FONT_SIZE + 2 * margin;

    // pdf-lib draws no appearance for a FreeText annotation, and some viewers
    // show nothing without one
    const appearance = pdfDoc.context.stream(
      `BT /Helv ${PAGE_STAMP_FONT_SIZE} Tf 0.4 g ${margin} ${margin + 1} Td ${font.encodeText(text)} Tj ET`,
      {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, width, height],
        Resources: { Font: { Helv: font.ref } },
      });

    const page = pdfDoc.getPages()[pageNumber];
    const {rect, matrix} = this.pageStampPlace(page, width, height);
    // the appearance is turned with the page, so that the text reads upright
    appearance.dict.set(PDFName.of('Matrix'), pdfDoc.context.obj(matrix));
    const stamp = pdfDoc.context.obj({
      Type: 'Annot',
      Subtype: 'FreeText',
      Rect: rect,
      Contents: PDFString.of(text),
      NM: PDFString.of(`${PAGE_STAMP_NAME}${markerNumber}`),
      T: PDFString.of(MARKER_AUTHOR),
      DA: PDFString.of(`/Helv ${PAGE_STAMP_FONT_SIZE} Tf 0.4 g`),
      Q: 2,  // right-aligned
      F: PAGE_STAMP_FLAGS,
      Border: [0, 0, 0],
      AP: { N: pdfDoc.context.register(appearance) },
    });
    this.appendAnnotation(page, pdfDoc.context.register(stamp));
  }

  /// @brief Where the page stamp goes: the bottom-right corner as the page is
  /// shown, whatever its rotation.
  ///
  /// A page turned by /Rotate (a landscape scan, say) shows another corner of
  /// its crop box at the bottom right, and would show the text sideways.
  ///
  /// @param page Page to stamp.
  /// @param width Width of the stamp, as it reads.
  /// @param height Height of the stamp, as it reads.
  /// @return The rectangle of the annotation, in the page's own coordinates,
  ///   and the matrix that turns its appearance back upright.
  pageStampPlace(page: PDFPage, width: number, height: number): { rect: number[], matrix: number[] } {
    const {x, y, width: w, height: h} = page.getCropBox();
    const m = 5;  // margin to the edges
    const angle = ((page.getRotation().angle % 360) + 360) % 360;
    switch (angle) {
      case 90:  // shown turned clockwise: its top-right corner ends at the bottom right
        return { rect: [x + w - m - height, y + h - m - width, x + w - m, y + h - m], matrix: [0, 1, -1, 0, 0, 0] };
      case 180:
        return { rect: [x + m, y + h - m - height, x + m + width, y + h - m], matrix: [-1, 0, 0, -1, 0, 0] };
      case 270:
        return { rect: [x + m, y + m, x + m + height, y + m + width], matrix: [0, -1, 1, 0, 0, 0] };
      default:
        return { rect: [x + w - m - width, y + m, x + w - m, y + m + height], matrix: [1, 0, 0, 1, 0, 0] };
    }
  }

  /// @brief Whether an annotation is the visible page number of addPageStamp.
  ///
  /// The `NM` says so. An editor that writes the file again may drop it: the
  /// text `Page <n>` then counts too, but only with the ReadOnly and Locked
  /// flags of the stamp. A grader's own note that reads "Page 3" has neither,
  /// and must not be removed from the copy.
  ///
  /// @param annot Annotation dictionary to read.
  /// @return True for a page stamp, which the import removes.
  isPageStamp(annot: PDFDict | undefined): boolean {
    if (annot?.get(PDFName.of('Subtype')) !== PDFName.of('FreeText')) {
      return false;
    }
    if (decodedText(annot.get(PDFName.of('NM')))?.startsWith(PAGE_STAMP_NAME)) {
      return true;
    }
    const flags = annot.get(PDFName.of('F'));
    const locked = PAGE_STAMP_FLAGS & ~PAGE_STAMP_PRINT;
    return flags instanceof PDFNumber && (flags.asNumber() & locked) === locked
      && PAGE_STAMP_CONTENTS.test(decodedText(annot.get(PDFName.of('Contents'))) ?? '');
  }

  /// @brief Author an annotation is signed with.
  ///
  /// @param annot Annotation dictionary to read.
  /// @return The author, or undefined when the annotation carries none.
  markerAuthor(annot: PDFDict | undefined): string | undefined {
    return decodedText(annot?.get(PDFName.of('T')));
  }

  /// @brief Whether an annotation is one of the markers addAnnotation stamps.
  ///
  /// The author alone used to say so, and an editor that writes the file again
  /// can rename it (or only re-encode it, which pdf-lib then reads as another
  /// class). An unrecognised marker is neither checked nor removed: it stays
  /// in the copy, where it counts as something the grader wrote. The text is
  /// the marker's own, so it answers for the author when that one is gone.
  ///
  /// @param annot Annotation dictionary to read.
  /// @return True for a marker, whoever signed it.
  isMarker(annot: PDFDict | undefined): boolean {
    if (this.isPageStamp(annot)) {
      return false;  // signed by RMN too, but it carries no order to check
    }
    return this.markerAuthor(annot) === MARKER_AUTHOR
      || MARKER_CONTENTS.test(decodedText(annot?.get(PDFName.of('Contents'))) ?? '');
  }

  /// @brief Number stamped in the marker annotation added by addAnnotation.
  ///
  /// @param annot Annotation dictionary to read.
  /// @return The number of a `Page<n> - NE PAS TOUCHER!` marker, or undefined
  ///   when the annotation carries no number any more.
  markerPageNumber(annot: PDFDict | undefined): number | undefined {
    const match = MARKER_CONTENTS.exec(decodedText(annot?.get(PDFName.of('Contents'))) ?? '');
    return match ? parseInt(match[1]) : undefined;
  }

  /// @brief First number used by the markers of an exported document.
  ///
  /// The export numbered the pages from 0 up to v1.6.8 and numbers them from 1
  /// since. A document is checked against one base only: accepting both on
  /// every page would also accept a page that moved by exactly one position.
  /// It has to be read before checkAnnotationAndRemove strips any marker.
  ///
  /// @param pdfDoc Document sent back by the user.
  /// @return 0 for a document exported with the old numbering, 1 otherwise.
  markerBase(pdfDoc): number {
    for (const page of pdfDoc.getPages()) {
      const annots = page.node.lookup(PDFName.of('Annots'));
      if (!(annots instanceof PDFArray)) {
        continue;
      }
      for (let i = 0; i < annots.size(); i++) {
        const annot = page.doc.context.lookup(annots.get(i)) as PDFDict;
        if (this.isMarker(annot) && this.markerPageNumber(annot) === 0) {
          return 0;
        }
      }
    }
    return 1;
  }

  /// @brief Order to put the pages of an exported document back in.
  ///
  /// Every page carries the number of its place in the marker addAnnotation
  /// stamped on it, so pages a grader shuffled can be sorted back by it. They
  /// are only when that is safe: each page carries exactly one readable
  /// marker, and the numbers are those of the export, each exactly once.
  ///
  /// @param pdfDoc Document sent back by the user, markers still on.
  /// @param base Numbering base of the markers, from markerBase.
  /// @return The index of the page that belongs at each place (the identity
  ///   when nothing moved), or null when the pages cannot be put in order.
  markerOrder(pdfDoc: PDFDocument, base: number): number[] | null {
    const pages = pdfDoc.getPages();
    const order: (number | undefined)[] = new Array(pages.length).fill(undefined);
    for (let p = 0; p < pages.length; p++) {
      const annots = pages[p].node.lookup(PDFName.of('Annots'));
      const numbers: number[] = [];
      if (annots instanceof PDFArray) {
        for (let i = 0; i < annots.size(); i++) {
          const annot = pdfDoc.context.lookup(annots.get(i));
          if (annot instanceof PDFDict && this.isMarker(annot)) {
            numbers.push(this.markerPageNumber(annot));
          }
        }
      }
      if (numbers.length !== 1 || numbers[0] === undefined) {
        return null;
      }
      const place = numbers[0] - base;
      if (place < 0 || place >= pages.length || order[place] !== undefined) {
        return null;
      }
      order[place] = p;
    }
    return order as number[];
  }

  /// @brief Puts the pages of a document in another order, in place.
  ///
  /// The pages stay in their own document, so nothing but their order
  /// changes: their annotations (the markers, whatever the grader wrote), the
  /// subject the import compares with the name of the file, a form the grader
  /// filled. A copy into a new document would lose what is not on the pages,
  /// and drag the old page tree along through the annotations' /P.
  ///
  /// @param pdfDoc Document to reorder.
  /// @param order Index of the page to put at each place, from markerOrder.
  reorderPages(pdfDoc: PDFDocument, order: number[]): void {
    const pages = pdfDoc.getPages();
    for (let k = pages.length - 1; k >= 0; k--) {
      pdfDoc.removePage(k);
    }
    order.forEach((page) => pdfDoc.addPage(pages[page]));
  }

  /// @brief The pages of a shuffled document that are not at their place.
  ///
  /// Spelled out for the user, with the copy each page belongs to, so that
  /// they can tell what the grader did before accepting the new order.
  ///
  /// @param order Index of the page that belongs at each place, from markerOrder.
  /// @param pagesPerCopy Number of pages of each copy in the document.
  /// @param copyNumbers The number ("Copie N") of each copy of the document,
  ///   in order, from the csv; without it, copies are counted in the file.
  /// @return One line per misplaced page, in the order they are in the file.
  misplacedPages(order: number[], pagesPerCopy: number, copyNumbers?: number[]): string[] {
    const places = new Array<number>(order.length);
    order.forEach((page, place) => { places[page] = place; });
    const lines: string[] = [];
    places.forEach((place, page) => {
      if (place !== page) {
        const k = Math.floor(place / pagesPerCopy);
        const copy = copyNumbers?.[k] !== undefined ? `Copie ${copyNumbers[k]}` : `${k + 1}e copie du fichier`;
        lines.push(`La page ${page + 1} est la page ${place + 1} (${copy}, `
          + `page ${place % pagesPerCopy + 1}/${pagesPerCopy}).`);
      }
    });
    return lines;
  }

  /// @brief Asks what to do with the documents whose pages were shuffled.
  ///
  /// @param details Each shuffled document, with its misplaced pages to unfold.
  /// @return The user's choice; closing the dialog any other way cancels.
  async askReorder(details: ReorderDetail[]): Promise<ReorderChoice> {
    const dialogRef = this.dialog.open<ReorderDialogComponent, unknown, ReorderChoice>(
      ReorderDialogComponent, { width: '90%', maxWidth: '640px', data: { details } });
    return (await firstValueFrom(dialogRef.afterClosed())) ?? 'cancel';
  }

  /// @brief The zip sent back, with the shuffled documents reordered.
  ///
  /// Every other file is kept as it is: a zip of the shuffled documents alone
  /// would be refused, with a batch missing and a csv naming the others.
  ///
  /// @param zipContent The zip as the user sent it.
  /// @param reordered Reordered bytes of each shuffled document, by its path.
  /// @return The new zip.
  async reorderedZip(zipContent: JSZip, reordered: Map<string, Uint8Array>): Promise<Blob> {
    const zip = new JSZip();
    for (const [name, entry] of Object.entries(zipContent.files)) {
      if (entry.dir || name.startsWith('__MACOSX')) {
        continue;
      }
      zip.file(name, reordered.get(name) ?? await entry.async('uint8array'));
    }
    return zip.generateAsync({type: 'blob'});
  }

  /// @brief Checks that a page still carries its own marker and removes it.
  ///
  /// @param pdfDoc Document sent back by the user.
  /// @param pageNumber Index of the page to check.
  /// @param base Numbering base of the markers, from markerBase.
  /// @param renamed Collects the pages whose marker is signed by someone else,
  ///   to warn about the document once instead of page by page.
  /// @return False when the page carries the marker of another page, which
  ///   means the pages were moved, inserted or removed.
  checkAnnotationAndRemove(pdfDoc, pageNumber, base: number, renamed: number[] = []) {
    const page = pdfDoc.getPages()[pageNumber];
    const annots = page.node.lookup(PDFName.of('Annots'));
    const newAnnotsArray = PDFArray.withContext(pdfDoc.context);
    for (let i = 0; i < annots.size(); i++) {
      const annotRef = annots.get(i);
      const annot = page.doc.context.lookup(annotRef) as PDFDict;
      if (this.isPageStamp(annot)) {
        continue;  // the visible page number goes with the marker
      }
      if (this.isMarker(annot)) {
        if (this.markerAuthor(annot) !== MARKER_AUTHOR) {
          renamed.push(pageNumber + 1);
        }
        // compare the whole number: Page1 used to be a prefix of Page10 and up
        const marker = this.markerPageNumber(annot);
        if (marker !== undefined && marker !== pageNumber + base) {
          return false;
        }
      } else {
        newAnnotsArray.push(annotRef);
      }
    }
    page.node.set(PDFName.of('Annots'), newAnnotsArray);
    return true;
  }

  onFileSelected(event: any) {
    const file = event.target.files[0];
    if (file) {
      this.uploadZipFile(file);
    }
  }

  onDrop(event: DragEvent) {
    event.preventDefault();
    const file = event.dataTransfer?.files[0];
    if (file) {
      this.uploadZipFile(file);
    }
  }

  onDragOver(event: DragEvent) {
    event.preventDefault();
  }

  async readFileSync(file: File | Blob, text = false): Promise<string | ArrayBuffer> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(reader.result);
      };
      reader.onerror = reject;
      text ? reader.readAsText(file) : reader.readAsArrayBuffer(file);
    });
  }

  async parseCSVGrades(filename: string, file: File | Blob, grades: any,
                       order: { [pdfName: string]: number[] } = {}) {
    // Entire file
    const text: string = String(await this.readFileSync(file, true));
    const lines = csvLines(text);
    if (lines.length === 0) {
      this.notificationService.showError(`Csv file (${filename}) is empty.`, 'Erreur!');
      return -1;
    }

    // header: separator, then the Note and Index columns
    const sep = detectSeparator(lines[0]);
    let values = splitCsvLine(lines[0], sep).map((v) => v.trim());
    const nCols = values.length;
    const gradeIndex = values.indexOf('Note');
    const docIndex = values.indexOf('Index');
    // which batch each row's copy is in, for copiesInZipOrder
    const fileIndex = values.indexOf('Fichier');
    const broken = new Set<string>();
    const fileOrder: { [pdfName: string]: number[] } = {};
    let skippedRow = false;
    if (gradeIndex === -1 || docIndex === -1) {
      this.notificationService.showError(`Csv file (${filename}) does not have either Note or/and Index columns.`, 'Erreur!');
      return -1;
    }

    // find grades for indices
    let n = 0;
    for (const line of lines.slice(1)) {
      values = splitCsvLine(line, sep).map((v) => v.trim());
      if (values.length !== nCols) {
        this.notificationService.showError(`Csv file (${filename}) has an invalid row: ${line}`, 'Erreur!');
        skippedRow = true;
        continue;
      }
      const grade = parseFloat(values[gradeIndex].replace(',', '.'));
      // parseInt never throws: a non-numeric Index used to be dropped silently
      const index = parseInt(values[docIndex], 10);
      const pdfName = fileIndex === -1 ? undefined : values[fileIndex];
      if (pdfName !== undefined) {
        // a row without a grade still holds its copy's place in the batch;
        // a batch with an unreadable Index cannot say where its copies are
        if (isNaN(index)) {
          broken.add(pdfName);
        } else {
          (fileOrder[pdfName] ??= []).push(index);
        }
      }
      if (isNaN(grade)) {
        continue;  // no grade for this copy
      }
      if (isNaN(index)) {
        this.notificationService.showError(`Csv file (${filename}) has an invalid Index for row: ${line}`, 'Erreur!');
        continue;
      }
      grades[index] = grade;
      ++n;
    }
    // a row skipped leaves its batch one copy short, in an unknown place
    if (!skippedRow) {
      for (const [pdfName, indices] of Object.entries(fileOrder)) {
        if (!broken.has(pdfName)) {
          order[pdfName] = indices;
        }
      }
    }
    return n;
  }

  /// @brief The pages' annotations as pdf.js reads them, to check pdf-lib's
  ///   reading against; null when the viewer has not loaded pdf.js.
  async readWithPdfjs(bytes: Uint8Array): Promise<string[] | null> {
    const reading = await annotationsByPageWithPdfjs(bytes);
    if (reading === null) {
      console.warn('pdf.js is not loaded: the imported pdfs are read by pdf-lib alone');
    }
    return reading;
  }

  async timeout(ms = 0) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async uploadZipFile(file: File) {
    const nPagesPerQuestionArray = this.data.nPagesPerQuestion;
    const nPagesPerQuestion = new Map<string, number>(nPagesPerQuestionArray);
    const zip = new JSZip();

    const grades = {};
    const csvOrder: { [pdfName: string]: number[] } = {};
    const mergedFiles = new Map<string, ArrayBuffer>();
    const pdfFilesByIndex = new Map<string, string>();
    const mergedPDFDocs = {};
    const errorMessages = {};
    const errorCopies = {};
    // every pdf of the zip once read and checked, with the order its pages
    // belong in when a grader shuffled them, to ask about them all at once
    const loaded: { pdfFile: string, pdfDoc: PDFDocument, questionIndex: string, pagesPerQuestion: number,
      markerBase: number, order?: number[] }[] = [];
    const reorderDetails: ReorderDetail[] = [];

    this.percentageDone = 0;
    this.processing = true;
    this.info = 'Loading (1/4)';
    let i = 0;
    try {
      const zipContent = await JSZip.loadAsync(file);
      const zipMergedFiles = Object.keys(zipContent.files).filter((filename) => filename.endsWith('.pdf'));
      const zipMergedCSV = Object.keys(zipContent.files).filter((filename) => filename.endsWith('.csv'));
      const nLength = zipMergedFiles.length + zipMergedCSV.length;

      for (const f of zipMergedFiles) {
        if (!f.startsWith('__MACOSX')) {
          const match = f.match(/Q(\d+)(?=(_\d+)?.pdf$)/);
          if (!match) {
            this.notificationService.showError(`Ignoring this pdf document name that does not match a question: ${f}.`, 'Warning');
          } else {
            const pdfDoc = await zipContent.file(f).async('arraybuffer');
            mergedFiles[f] = pdfDoc;
            // get index after question index
            const questionIndex = parseInt(match[1]);  // get only the number without Q
            let suffix = f.slice(match.index! + match[0].length);  // get suffix after question index
            suffix = suffix.slice(0, suffix.lastIndexOf('.'));  // remove extension
            suffix = suffix.replace('_', '');  // remove leading underscore if any
            const indexKey = suffix ? parseInt(suffix) : 0;
            pdfFilesByIndex[1e6 * questionIndex + indexKey] = f;  // large multiplier to avoid collisions
          }

          i++;
          this.percentageDone = Math.round(50 * i / nLength);
        }
      }

      for (const f of zipMergedCSV) {
        if (!f.startsWith('__MACOSX')) {
          const csvDoc = await zipContent.file(f).async('blob');
          await this.parseCSVGrades(f, csvDoc, grades, csvOrder);
          i++;
          this.percentageDone = Math.round(50 * i / nLength);
        }
      }

      this.info = 'Processing (2/4)';
      // loading and merge PDFs based on their question indices
      // sort names to process them in the right order
      const keys = Object.keys(pdfFilesByIndex);
      keys.sort();

      // the copies are matched to the merged pages by position only, so a
      // batch missing in the middle (Q5_7.pdf absent, Q5_8.pdf present) would
      // hand every copy after it the pages of another student
      const batchesByQuestion = new Map<number, number[]>();
      for (const index of keys) {
        const questionIndex = Math.floor(Number(index) / 1e6);
        const batches = batchesByQuestion.get(questionIndex) ?? [];
        batches.push(Number(index) % 1e6);
        batchesByQuestion.set(questionIndex, batches);
      }
      for (const [questionIndex, batches] of batchesByQuestion) {
        const absent = Array.from({length: Math.max(...batches)}, (_, b) => b)
          .filter((b) => !batches.includes(b))
          .map((b) => `Q${questionIndex}${b > 0 ? `_${b}` : ''}.pdf`);
        if (absent.length > 0) {
          this.notificationService.showError(`The zip is missing ${absent.join(', ')}: the copies after it would get the pages of other copies. Nothing was replaced.`, 'Erreur');
          this.processing = false;
          return;
        }
      }
      // first pass: read and check every pdf, and find the shuffled ones
      i = 0;
      for (const index of keys) {
        const pdfFile = pdfFilesByIndex[index];
        try {
          // a pdf editor may leave the export's object stream behind, which
          // pdf-lib would read instead of the annotated pages
          const pdfDoc = await PDFDocument.load(dropUnreachableObjectStreams(mergedFiles[pdfFile]).bytes);
          // and whatever else it may misread: pdf.js reads the file through
          // its cross-references, and both must see the same pages and the
          // same annotations on each (before the markers are removed)
          const pdfjsReading = await this.readWithPdfjs(new Uint8Array(mergedFiles[pdfFile]));
          const difference = pdfjsReading && readingDifference(annotationsByPage(pdfDoc), pdfjsReading);
          if (difference) {
            this.notificationService.showError(
              `${pdfFile} ne se lit pas correctement (${difference}) : un éditeur pdf l'a probablement `
              + `mal réenregistré. Réparez-le (par ex. qpdf in.pdf out.pdf) ou exportez-le de nouveau. `
              + `Rien n'a été remplacé.`, 'Erreur');
            this.processing = false;
            return;
          }

          // recover question index
          const match = pdfFile.match(/Q\d+(?=(_\d+)?.pdf$)/);
          const questionIndex = match[0];

          const pdfSubject = pdfDoc.getSubject();
          const pdfName = pdfFile.split('/').length > 0 ? pdfFile.split('/').pop() : pdfFile;
          if (pdfSubject !== pdfName) {
            this.notificationService.showError(`The pdf document name has been changed or the subject metadata has been modified: ${pdfName} instead of ${pdfSubject}.`, 'Error');
            this.processing = false;
            return;
          }

          const pagesPerQuestion = nPagesPerQuestion.get(questionIndex);
          if (!(pagesPerQuestion > 0)) {
            // a question missing from the task definition used to flow as NaN
            // through the page arithmetic and produce empty documents
            this.notificationService.showError(`Nombre de pages inconnu pour ${questionIndex}.`, 'Erreur');
            this.processing = false;
            return;
          }
          const markerBase = this.markerBase(pdfDoc);
          // pages a grader shuffled can be put back in order by their markers
          const order = this.markerOrder(pdfDoc, markerBase);
          const shuffled = order !== null && order.some((page, place) => page !== place);
          if (shuffled) {
            const moved = this.misplacedPages(order, pagesPerQuestion, csvOrder[pdfName]);
            reorderDetails.push({
              label: `${pdfFile} : ${moved.length} page(s) déplacée(s) sur ${order.length}`,
              items: moved,
            });
          }
          loaded.push({ pdfFile, pdfDoc, questionIndex, pagesPerQuestion, markerBase,
            order: shuffled ? order : undefined });
        } catch (pdfError) {
          // going on without its pages would shift every later copy onto the
          // pages of another student, so nothing is replaced. The usual cause
          // is a pdf editor that re-saved the file and left stale objects in
          // it: pdf-lib reads them, unlike most viewers.
          console.error(`Error processing merged file: ${pdfFile}`, pdfError);
          this.notificationService.showError(`Error processing merged file: ${pdfFile}. It was probably re-saved by a pdf editor: repair it (e.g. qpdf in.pdf out.pdf) or export it again. Nothing was replaced.`, 'Erreur');
          this.processing = false;
          return;
        }
        i++;
        this.percentageDone = 50 + Math.round(25 * i / keys.length);
      }

      const shuffledDocs = loaded.filter((doc) => doc.order !== undefined);
      if (shuffledDocs.length > 0) {
        this.processing = false;
        const choice = await this.askReorder(reorderDetails);
        if (choice === 'cancel') {
          this.notificationService.showInfo('Import annulé : rien n\'a été remplacé.', 'Information');
          return;
        }
        shuffledDocs.forEach((doc) => this.reorderPages(doc.pdfDoc, doc.order));
        if (choice === 'download') {
          const reordered = new Map<string, Uint8Array>();
          for (const doc of shuffledDocs) {
            reordered.set(doc.pdfFile, await doc.pdfDoc.save());
          }
          const stem = file.name.replace(/\.zip$/i, '');
          saveAs(await this.reorderedZip(zipContent, reordered), `${stem}_ordonne.zip`);
          this.notificationService.showInfo(
            `Les pages ont été remises dans l'ordre dans ${stem}_ordonne.zip. Vérifiez-le, puis téléversez-le.`,
            'Information');
          return;
        }
        // the import goes on with the pages in order: the checks below see
        // them as if they had never moved
        this.processing = true;
      }

      // second pass: check and remove the markers, and merge the pages
      i = 0;
      for (const { pdfFile, pdfDoc, questionIndex, pagesPerQuestion, markerBase } of loaded) {
        try {
          // initialize merged PDF doc if not already done
          if (!mergedPDFDocs[questionIndex]) {
            mergedPDFDocs[questionIndex] = await PDFDocument.create();
            errorMessages[questionIndex] = [];
          }

          const errorMessagesDoc = [];
          const renamedMarkers: number[] = [];
          for (let j = 0; j < pdfDoc.getPageCount(); j++) {
            try {
              if (!this.checkAnnotationAndRemove(pdfDoc, j, markerBase, renamedMarkers)) {
                this.notificationService.showError(`The page order of the pdf document ${pdfFile} has been changed: page ${j + 1} is not at the right place.`, 'Error');
                this.processing = false;
                return;
              }
              if (j % pagesPerQuestion === 0) {
                await this.hideCopyIndex(pdfDoc, j);
              }
            } catch (pdfError) {
              const p = j + 1;
              const errorMessage = `Error checking annotation on page ${p} of document ${pdfFile}`;
              console.error(errorMessage, pdfError);
              errorMessagesDoc.push(j);
            }
          }

          // one warning for the whole document: a pdf editor that renames the
          // markers renames them all, and a page per notification would bury
          // the rest of the import under them
          if (renamedMarkers.length > 0) {
            const pages = renamedMarkers.slice(0, RENAMED_MARKERS_LISTED).join(', ');
            const more = renamedMarkers.length > RENAMED_MARKERS_LISTED ? ', ...' : '';
            this.notificationService.showWarning(`The marker of ${pdfFile} is no longer signed by ${MARKER_AUTHOR} on page ${pages}${more} (${renamedMarkers.length} of ${pdfDoc.getPageCount()}): a pdf editor wrote the file again. The pages were checked and the markers removed.`, 'Warning');
          }

          let k = 0;
          const pageCount = mergedPDFDocs[questionIndex].getPageCount();
          const copiedPages = await mergedPDFDocs[questionIndex].copyPages(pdfDoc, pdfDoc.getPageIndices());
          copiedPages.forEach((page) => {
            if (errorMessagesDoc.includes(k)) {
              errorMessages[questionIndex].push(pageCount + k);
            }
            k++;
            mergedPDFDocs[questionIndex].addPage(page);
          });
        } catch (pdfError) {
          console.error(`Error processing merged file: ${pdfFile}`, pdfError);
          this.notificationService.showError(`Error processing merged file: ${pdfFile}. It was probably re-saved by a pdf editor: repair it (e.g. qpdf in.pdf out.pdf) or export it again. Nothing was replaced.`, 'Erreur');
          this.processing = false;
          return;
        }
        i++;
        this.percentageDone = 75 + Math.round(25 * i / loaded.length);
      }

      // processing each question index and replace the original documents
      let nQuestionExams = 0;
      for (const questionIndex of Object.keys(mergedPDFDocs)) {
        const totalPageCount = mergedPDFDocs[questionIndex].getPageCount();
        const pagesPerQuestion = nPagesPerQuestion.get(questionIndex);
        nQuestionExams += totalPageCount / pagesPerQuestion;
      }

      // the copies each question's pages go to, before anything is split
      const copiesByQuestion: { [questionIndex: string]: DialogData['allExamsList'] } = {};
      for (const questionIndex of Object.keys(mergedPDFDocs)) {
        const pdfFiles = keys.map((key) => pdfFilesByIndex[key])
          .filter((f) => f.match(/Q\d+(?=(_\d+)?.pdf$)/)[0] === questionIndex);
        const inOrder = this.copiesInZipOrder(pdfFiles, csvOrder);
        if (inOrder !== null && inOrder.unknown.length > 0) {
          this.notificationService.showError(
            `Le csv de ${questionIndex} nomme des copies qui ne sont pas dans la tâche `
            + `(index ${inOrder.unknown.join(', ')}). Rien n'a été remplacé.`, 'Erreur');
          this.processing = false;
          return;
        }
        copiesByQuestion[questionIndex] = inOrder?.copies ?? this.copiesOfQuestion(questionIndex);
      }

      this.info = 'Splitting (3/4)';
      this.percentageDone = 0;
      i = 0;
      for (const questionIndex of Object.keys(mergedPDFDocs)) {
        await this.timeout();
        const mergedDoc = mergedPDFDocs[questionIndex];
        const totalPageCount = mergedDoc.getPageCount();
        const originalDocs = copiesByQuestion[questionIndex];
        const pagesPerQuestion = nPagesPerQuestion.get(questionIndex);
        // the pages go to the copies by position: one page more or less and
        // every copy after it gets another student's pages, so nothing is
        // replaced (a few copies were, with a warning about the rest)
        if (totalPageCount !== originalDocs.length * pagesPerQuestion) {
          this.notificationService.showError(
            `${questionIndex} a ${totalPageCount} page(s) au lieu de ${originalDocs.length * pagesPerQuestion} `
            + `(${originalDocs.length} copies de ${pagesPerQuestion} page(s)) : des pages ont été ajoutées ou `
            + `enlevées, ou un éditeur pdf a mal réenregistré le fichier. Rien n'a été remplacé.`, 'Erreur');
          this.processing = false;
          return;
        }

        let startPage = 0;
        let j = 0;
        errorCopies[questionIndex] = [];
        for (const originalDoc of originalDocs) {
          try {
            const singlePagePdf = await PDFDocument.create();
            const endPage = startPage + pagesPerQuestion;

            const copiedPages = await singlePagePdf.copyPages(mergedDoc, Array.from({length: pagesPerQuestion}, (_, l) => startPage + l));
            let k = j * pagesPerQuestion;
            copiedPages.forEach((page) => {
              if (errorMessages[questionIndex].includes(k) && !errorCopies[questionIndex].includes(j + 1)) {
                errorCopies[questionIndex].push(j + 1);
              }
              k++;
              singlePagePdf.addPage(page);
            });

            const pdfBytes = await singlePagePdf.save();
            const blob = new Blob([pdfBytes as Uint8Array<ArrayBuffer>], {type: 'application/pdf'});
            const fileName = originalDoc.filename + '.pdf';
            zip.file(fileName, blob);

            startPage = endPage;
            j++;
          } catch (innerError) {
            console.error(`Error processing original document: ${originalDoc.filename}.pdf`, innerError);
            this.notificationService.showError(`Error processing original document: ${originalDoc.filename}.pdf`, 'Erreur');
          }
          i++;
          this.percentageDone = Math.round(100 * i / nQuestionExams);
        }
      }

      for (const questionIndex of Object.keys(errorCopies)) {
        if (errorCopies[questionIndex].length > 0) {
          const message = `The ${questionIndex} have errors on copies: ${errorCopies[questionIndex].join(', ')}.`;
          console.warn(message);
          this.notificationService.showWarning(message + ' Check them.', 'Warning');
        }
      }

      const finalZipBlob = await zip.generateAsync({type: 'blob'});
      const finalZipFile = new File([finalZipBlob], 'split_documents.zip', {type: 'application/zip'});

      this.applyImportedGrades(grades);

      const uploadFormData = new FormData();
      this.userService.addTokens(uploadFormData);
      uploadFormData.append('job_id', this.data.jobId);
      uploadFormData.append('file', finalZipFile);
      uploadFormData.append('grades', JSON.stringify(grades));
      uploadFormData.append('questions', 'true');
      // the server reads the grades off the pages it was sent, for every copy
      // the csv did not already give a grade for
      uploadFormData.append('read_grades', this.readGrades ? 'true' : 'false');

      this.percentageDone = 0;
      this.info = 'Uploading (4/4)';
      const sub = this.http.post(`${SERVER_URL}documents/replace`, uploadFormData,
        {reportProgress: true, observe: 'events'})
        .subscribe(
          (data) => {
            if (data.type === HttpEventType.UploadProgress) {
              this.percentageDone = data.total ? Math.round(100 * data.loaded / data.total) : 0
            } else if (data.type === HttpEventType.Response) {
              if (data.ok) {
                this.reportSkippedQuestions(data.body);
                this.notificationService.showSuccess('Fichiers remplacés avec succès!', 'Succès');
                this.dialogRef.close({hasUploadedZip: true});
              } else {
                this.notificationService.showError('Erreur lors du remplacement des fichiers', 'Erreur');
              }
              sub.unsubscribe();
              this.processing = false;
            }
          }, (uploadError) => {
            console.error('Error replacing files:', uploadError);
            this.notificationService.showError('Erreur lors du remplacement des fichiers', 'Erreur');
            sub.unsubscribe();
            this.processing = false;
          });
    } catch (zipError) {
      console.error('Error processing zip file:', zipError);
      this.notificationService.showError('Erreur lors du traitement du fichier zip', 'Erreur');
      this.processing = false;
    }
  }
}
