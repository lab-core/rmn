import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { HttpEventType } from '@angular/common/http';
import JSZip from 'jszip';
import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFPage, PDFRawStream, PDFRef, PDFString, degrees,
} from 'pdf-lib';

import { PdfManagementDialogComponent } from './pdf-management-dialog.component';
import { DocumentsService, PDFSource } from 'src/app/services/documents.service';
import { NotificationService } from 'src/app/services/notification.service';
import { UserService } from 'src/app/services/user.service';
import { MATERIAL_MODULES, dialogRefSpy, notificationSpy, userServiceStub, waitUntil } from '../../testing/helpers';

/** The `Name` of the marker of every page, in page order. */
function markerNumbers(doc: PDFDocument): string[] {
  return doc.getPages().map((page) => {
    const annots = page.node.lookup(PDFName.of('Annots')) as PDFArray;
    const annot = page.doc.context.lookup(annots.get(0)) as PDFDict;
    return (annot.get(PDFName.of('Name')) as PDFString).decodeText();
  });
}

/** The marker of one page, as the dialog reads it. */
function marker(doc: PDFDocument, pageIndex: number): PDFDict {
  const page = doc.getPages()[pageIndex];
  const annots = page.node.lookup(PDFName.of('Annots')) as PDFArray;
  return page.doc.context.lookup(annots.get(0)) as PDFDict;
}

/** The text of the FreeText annotations of a page. */
function stampTexts(page: PDFPage): string[] {
  const annots = page.node.lookup(PDFName.of('Annots'));
  if (!(annots instanceof PDFArray)) {
    return [];
  }
  return annots.asArray()
    .map((ref) => page.doc.context.lookup(ref) as PDFDict)
    .filter((annot) => annot.get(PDFName.of('Subtype')) === PDFName.of('FreeText'))
    .map((annot) => (annot.get(PDFName.of('Contents')) as PDFString).decodeText());
}

/** Signs the marker of a page the way another pdf tool would. */
function signMarker(doc: PDFDocument, pageIndex: number, author: PDFString | PDFHexString): void {
  marker(doc, pageIndex).set(PDFName.of('T'), author);
}

/** An exported pdf whose markers another tool signed again, as an editor that
 *  writes the whole file does. */
async function resignMarkers(bytes: Uint8Array, author: () => PDFString | PDFHexString): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes);
  doc.getPages().forEach((_, i) => signMarker(doc, i, author()));
  return doc.save();
}

/** Rewrites the markers of a document the way the export numbered them before. */
function renumberMarkersFromZero(doc: PDFDocument): void {
  doc.getPages().forEach((page, i) => {
    const annots = page.node.lookup(PDFName.of('Annots')) as PDFArray;
    const annot = page.doc.context.lookup(annots.get(0)) as PDFDict;
    annot.set(PDFName.of('Contents'), PDFString.of(`Page${i} - NE PAS TOUCHER!`));
    annot.set(PDFName.of('Name'), PDFString.of(`Page${i}`));
  });
}

describe('PdfManagementDialogComponent', () => {
  let fixture: ComponentFixture<PdfManagementDialogComponent>;
  let component: PdfManagementDialogComponent;
  let http: HttpTestingController;
  let notification: jasmine.SpyObj<NotificationService>;

  beforeEach(() => {
    notification = notificationSpy();
    TestBed.configureTestingModule({
      declarations: [PdfManagementDialogComponent],
      imports: MATERIAL_MODULES,
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: NotificationService, useValue: notification },
        { provide: MatDialogRef, useValue: dialogRefSpy() },
        { provide: UserService, useValue: userServiceStub() },
        { provide: DocumentsService, useValue: {} },
        { provide: MAT_DIALOG_DATA, useValue: {
          jobId: 'job', index: '1', jobName: 'Exam', nPagesPerQuestion: [['Q1', 2]],
          nMaxPointsPerQuestion: new Map([['Q1', 10], ['Q2', 12]]), bonusEnabledMap: new Map(),
          examsList: [], allExamsList: [], offlineCopies: new Map(),
        } },
      ],
    });
    fixture = TestBed.createComponent(PdfManagementDialogComponent);
    component = fixture.componentInstance;
    http = TestBed.inject(HttpTestingController);
    fixture.detectChanges();
  });

  afterEach(() => http.verify());

  it('shows the default batch size and takes the user settings', () => {
    const input = fixture.nativeElement.querySelector('#maxCopies') as HTMLInputElement;
    expect(input.value).toBe('40');
    component.setmaxCopies({ target: { valueAsNumber: 25 } });
    expect(component.maxCopiesPerPdf).toBe(25);
    component.setCsvSeparator({ target: { value: ';' } });
    expect(component.csvSeparator).toBe(';');
  });

  it('reads the grades of a csv, detecting the separator and decimal comma', async () => {
    const grades: any = {};
    const comma = new Blob(['Fichier,Index,Note\nQ1.pdf,0,8.5\nQ1.pdf,1,7\nbad,row\n\n']);
    expect(await component.parseCSVGrades('notes.csv', comma, grades)).toBe(2);
    expect(grades).toEqual({ 0: 8.5, 1: 7 });
    expect(notification.showError).toHaveBeenCalledWith(jasmine.stringContaining('invalid row: bad,row'), 'Erreur!');

    const semicolon = new Blob(['Fichier;Index;Note\nQ1.pdf;3;7,5\n']);
    const more: any = {};
    expect(await component.parseCSVGrades('notes.csv', semicolon, more)).toBe(1);
    expect(more).toEqual({ 3: 7.5 });
  });

  it('copes with a byte-order mark, quoted separators and a non-numeric Index', async () => {
    const grades: any = {};
    const csv = new Blob(['\ufeffFichier,Nom,Index,Note\n"Q1, a.pdf","Dupont, Jean",2,9\nQ1.pdf,x,abc,5\n']);
    expect(await component.parseCSVGrades('notes.csv', csv, grades)).toBe(1);
    expect(grades).toEqual({ 2: 9 });
    // the row with the bad index used to be dropped without a word
    expect(notification.showError).toHaveBeenCalledWith(jasmine.stringContaining('invalid Index'), 'Erreur!');
  });

  it('refuses a csv without the Index and Note columns', async () => {
    const grades: any = {};
    expect(await component.parseCSVGrades('notes.csv', new Blob(['Fichier,Copie\na,1\n']), grades)).toBe(-1);
    expect(grades).toEqual({});
    expect(notification.showError).toHaveBeenCalledWith(jasmine.stringContaining('Note or/and Index'), 'Erreur!');
  });

  it('marks pages with a hidden annotation and recognises them again in place', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.addPage();
    component.addAnnotation(doc, 0);
    component.addAnnotation(doc, 1);

    expect(markerNumbers(doc)).toEqual(['Page1', 'Page2']);  // numbered from 1
    const base = component.markerBase(doc);
    expect(base).toBe(1);
    expect(component.checkAnnotationAndRemove(doc, 0, base)).toBeTrue();
    expect(component.checkAnnotationAndRemove(doc, 1, base)).toBeTrue();
    const annots = doc.getPages()[0].node.lookup(PDFName.of('Annots')) as PDFArray;
    expect(annots.size()).toBe(0);  // the marker is stripped once checked
  });

  it('tells the page stamp from the marker and from the grader\'s notes', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    component.addAnnotation(doc, 0);
    await component.addPageStamp(doc, 0);
    const annots = doc.getPages()[0].node.lookup(PDFName.of('Annots')) as PDFArray;
    const stamp = doc.context.lookup(annots.get(1)) as PDFDict;

    expect(component.isPageStamp(stamp)).toBeTrue();
    expect(component.isMarker(stamp)).toBeFalse();
    expect(component.isPageStamp(marker(doc, 0))).toBeFalse();
    // an editor that dropped the NM: the text and the locked flags still tell it
    stamp.delete(PDFName.of('NM'));
    expect(component.isPageStamp(stamp)).toBeTrue();
    stamp.set(PDFName.of('Contents'), PDFString.of('Page 1 : 4/5'));
    expect(component.isPageStamp(stamp)).toBeFalse();

    // a grader's own note that happens to read like the stamp stays a note
    const note = doc.context.obj({ Type: 'Annot', Subtype: 'FreeText', Contents: PDFString.of('Page 3') });
    expect(component.isPageStamp(note)).toBeFalse();
    note.set(PDFName.of('F'), PDFNumber.of(4));  // printed, but neither read-only nor locked
    expect(component.isPageStamp(note)).toBeFalse();
  });

  it('puts the page stamp in the bottom-right corner as the page is shown', async () => {
    const doc = await PDFDocument.create();
    const rects: number[][] = [];
    const matrices: number[][] = [];
    for (const angle of [0, 90, 180, 270]) {
      const page = doc.addPage([600, 800]);
      page.setRotation(degrees(angle));
      await component.addPageStamp(doc, doc.getPageCount() - 1);
      const annots = page.node.lookup(PDFName.of('Annots')) as PDFArray;
      const stamp = doc.context.lookup(annots.get(0)) as PDFDict;
      rects.push((stamp.lookup(PDFName.of('Rect')) as PDFArray).asArray().map((n) => Math.round((n as PDFNumber).asNumber())));
      const appearance = doc.context.lookup((stamp.lookup(PDFName.of('AP')) as PDFDict).get(PDFName.of('N'))) as PDFRawStream;
      matrices.push((appearance.dict.lookup(PDFName.of('Matrix')) as PDFArray).asArray().map((n) => (n as PDFNumber).asNumber()));
    }
    const [w, h] = [rects[0][2] - rects[0][0], rects[0][3] - rects[0][1]];  // as it reads

    expect(rects[0]).toEqual([595 - w, 5, 595, 5 + h]);  // bottom right of the page itself
    expect(rects[1]).toEqual([595 - h, 795 - w, 595, 795]);  // its top right, shown at the bottom right
    expect(rects[2]).toEqual([5, 795 - h, 5 + w, 795]);  // its top left
    expect(rects[3]).toEqual([5, 5, 5 + h, 5 + w]);  // its bottom left
    // and the text turned back upright
    expect(matrices).toEqual([[1, 0, 0, 1, 0, 0], [0, 1, -1, 0, 0, 0], [-1, 0, 0, -1, 0, 0], [0, -1, 1, 0, 0, 0]]);
  });

  it('sorts shuffled pages back by their marker, and only when it is safe', async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 3; i++) {
      doc.addPage();
      component.addAnnotation(doc, i);
      await component.addPageStamp(doc, i);
    }
    expect(component.markerOrder(doc, 1)).toEqual([0, 1, 2]);

    const shuffled = await PDFDocument.create();
    (await shuffled.copyPages(doc, [2, 0, 1])).forEach((p) => shuffled.addPage(p));
    shuffled.setSubject('Q1.pdf');
    const order = component.markerOrder(shuffled, 1);
    expect(order).toEqual([1, 2, 0]);
    // what the grader may have left at the level of the document stays
    const form = shuffled.context.obj({ Fields: [] });
    shuffled.catalog.set(PDFName.of('AcroForm'), form);
    const size = (await shuffled.save()).length;
    component.reorderPages(shuffled, order);
    const bytes = await shuffled.save();
    const back = await PDFDocument.load(bytes);
    expect(markerNumbers(back)).toEqual(['Page1', 'Page2', 'Page3']);
    expect(back.getSubject()).toBe('Q1.pdf');
    expect(back.catalog.get(PDFName.of('AcroForm'))).toBeDefined();
    expect(bytes.length).toBeLessThan(size * 1.1);  // no second page tree dragged along
    [0, 1, 2].forEach((p) => expect(component.checkAnnotationAndRemove(back, p, 1)).toBeTrue());

    // a page twice, a page without its marker, a page from elsewhere
    const twice = await PDFDocument.create();
    (await twice.copyPages(doc, [0, 0, 2])).forEach((p) => twice.addPage(p));
    expect(component.markerOrder(twice, 1)).toBeNull();
    const blank = await PDFDocument.create();
    (await blank.copyPages(doc, [1, 0])).forEach((p) => blank.addPage(p));
    blank.addPage();
    expect(component.markerOrder(blank, 1)).toBeNull();
    const shorter = await PDFDocument.create();
    (await shorter.copyPages(doc, [2, 0])).forEach((p) => shorter.addPage(p));
    expect(component.markerOrder(shorter, 1)).toBeNull();
  });

  it('spells out the misplaced pages with the copy they belong to', () => {
    // three copies of two pages: the second copy's pages swapped, nothing else
    expect(component.misplacedPages([0, 1, 3, 2, 4, 5], 2, [7, 8, 9])).toEqual([
      'La page 3 est la page 4 (Copie 8, page 2/2).',
      'La page 4 est la page 3 (Copie 8, page 1/2).',
    ]);
    // without a csv, the copies are counted in the file
    expect(component.misplacedPages([0, 1, 3, 2, 4, 5], 2)).toEqual([
      'La page 3 est la page 4 (2e copie du fichier, page 2/2).',
      'La page 4 est la page 3 (2e copie du fichier, page 1/2).',
    ]);
    expect(component.misplacedPages([0, 1, 2], 1)).toEqual([]);
  });

  it('sorts back the pages of a document numbered from 0', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.addPage();
    component.addAnnotation(doc, 0);
    component.addAnnotation(doc, 1);
    renumberMarkersFromZero(doc);
    const shuffled = await PDFDocument.create();
    (await shuffled.copyPages(doc, [1, 0])).forEach((p) => shuffled.addPage(p));

    const base = component.markerBase(shuffled);
    expect(base).toBe(0);
    expect(component.markerOrder(shuffled, base)).toEqual([1, 0]);
  });

  // Documents exported before the markers were numbered from 1 are still out
  // there in the hands of the correctors, numbered from 0.
  it('reads back a document whose markers start at page 0', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.addPage();
    component.addAnnotation(doc, 0);
    component.addAnnotation(doc, 1);
    renumberMarkersFromZero(doc);

    expect(markerNumbers(doc)).toEqual(['Page0', 'Page1']);
    const base = component.markerBase(doc);
    expect(base).toBe(0);
    expect(component.checkAnnotationAndRemove(doc, 0, base)).toBeTrue();
    expect(component.checkAnnotationAndRemove(doc, 1, base)).toBeTrue();
  });

  // An editor that writes the file again can rename the author of the markers,
  // or only re-encode it, which pdf-lib then reads as another class. Neither
  // used to be recognised: the page was not checked and the marker stayed in
  // the copy, where it counts as something the grader wrote.
  it('recognises a marker whose author was re-encoded or renamed', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.addPage();
    component.addAnnotation(doc, 0);
    component.addAnnotation(doc, 1);
    signMarker(doc, 0, PDFHexString.fromText('RMN'));  // the same author, in hexadecimal
    signMarker(doc, 1, PDFString.of('Aperçu'));  // renamed by the editor

    const renamed: number[] = [];
    const base = component.markerBase(doc);
    expect(component.checkAnnotationAndRemove(doc, 0, base, renamed)).toBeTrue();
    expect(component.checkAnnotationAndRemove(doc, 1, base, renamed)).toBeTrue();
    expect(renamed).toEqual([2]);  // only the one that is not ours any more
    for (const page of doc.getPages()) {
      expect((page.node.lookup(PDFName.of('Annots')) as PDFArray).size()).toBe(0);
    }
  });

  it('leaves what the grader wrote alone, whoever signed it', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    component.addAnnotation(doc, 0);
    marker(doc, 0).set(PDFName.of('Contents'), PDFString.of('Bravo'));
    signMarker(doc, 0, PDFString.of('Aperçu'));

    const renamed: number[] = [];
    expect(component.checkAnnotationAndRemove(doc, 0, 1, renamed)).toBeTrue();
    expect(renamed).toEqual([]);
    expect((doc.getPages()[0].node.lookup(PDFName.of('Annots')) as PDFArray).size()).toBe(1);
  });

  it('detects a page that was moved to another position', async () => {
    const source = await PDFDocument.create();
    source.addPage();
    component.addAnnotation(source, 0);  // marked as page 1

    const dest = await PDFDocument.create();
    dest.addPage();
    const [copied] = await dest.copyPages(source, [0]);
    dest.addPage(copied);  // now at position 1

    expect(component.checkAnnotationAndRemove(dest, 1, component.markerBase(dest))).toBeFalse();
  });

  it('stamps the copy number on the first page without changing the page count', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    await component.addCopyIndex(doc, 42);
    await component.hideCopyIndex(doc, 0);
    expect(doc.getPageCount()).toBe(1);
    const bytes = await doc.save();
    expect(bytes.length).toBeGreaterThan(500);
  });

  // The dialog is opened from the correction screen of one question, but the
  // zip sent back carries whatever was exported -- often every question -- and
  // so does its csv. Matching only the selected question dropped the rest on
  // the floor and warned about the indices it could not place.
  it('grades copies of every question of the task, not only the selected one', () => {
    const q1: any = { document_index: 0, question: 'Q1', status: 'TO VALIDATE' };
    const q2: any = { document_index: 1, question: 'Q2', status: 'TO VALIDATE' };
    component.data.examsList = [q1];            // the question being corrected
    component.data.allExamsList = [q1, q2];     // the whole task

    component.applyImportedGrades({ 0: 8.5, 1: 11 });

    expect(q1.grade).toBe(8.5);
    expect(q1.status).toBe('VALIDATED');
    expect(q2.grade).toBe(11);
    expect(q2.status).toBe('VALIDATED');
    expect(notification.showWarning).not.toHaveBeenCalled();
  });

  it('holds back a grade that is negative or above its question maximum', () => {
    const q1: any = { document_index: 0, question: 'Q1', status: 'TO VALIDATE' };
    const q2: any = { document_index: 1, question: 'Q2', status: 'TO VALIDATE' };
    component.data.allExamsList = [q1, q2];

    component.applyImportedGrades({ 0: 12, 1: -1, 7: 5 });

    // Q1 is out of 10, Q2 out of 12
    expect(q1.status).toBe('TO VALIDATE');
    expect(q2.status).toBe('TO VALIDATE');
    expect(notification.showError).toHaveBeenCalledWith(
      jasmine.stringContaining('0, 1'), 'Erreur');
    expect(notification.showWarning).toHaveBeenCalledWith(
      jasmine.stringContaining('7'), 'Attention');
  });

  it('names the questions the server refused to replace', () => {
    component.reportSkippedQuestions({ response: 'OK', skipped_questions: ['Q2', 'Q3'] });
    expect(notification.showWarning).toHaveBeenCalledWith(
      jasmine.stringContaining('Q2, Q3'), 'Attention');

    notification.showWarning.calls.reset();
    // an upload that wrote everything it carried says nothing
    component.reportSkippedQuestions({ response: 'OK', skipped_questions: [] });
    component.reportSkippedQuestions({ response: 'OK' });
    expect(notification.showWarning).not.toHaveBeenCalled();
  });

  // A Q3 share link lists Q3's copies and nothing else, so the pages of the
  // other questions in the zip have nowhere to be split back to. They were
  // dropped here, before the upload -- which is why the server, which only
  // ever saw Q3, had nothing to refuse.
  it('says a question of the zip has no copies reachable from this link', () => {
    component.data.allExamsList = [
      { document_index: 0, question: 'Q3' },
      { document_index: 1, question: 'Q3' },
    ];

    expect(component.copiesOfQuestion('Q3').length).toBe(2);
    expect(notification.showWarning).not.toHaveBeenCalled();

    expect(component.copiesOfQuestion('Q1')).toEqual([]);
    expect(notification.showWarning).toHaveBeenCalledWith(
      jasmine.stringContaining('Q1'), 'Attention');
  });
});

/** `pdf` as Preview writes it again: a classic cross-reference table, and
 *  left in the file, unreachable, the export's cross-reference stream and an
 *  object stream holding its page tree with only the first page. */
async function editorResaved(pdf: Uint8Array): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdf);
  const pages = doc.catalog.get(PDFName.of('Pages')) as PDFRef;
  const first = doc.getPages()[0].ref;
  const text = new TextDecoder('latin1').decode(await doc.save({ useObjectStreams: false }));
  const header = `${pages.objectNumber} 0 `;
  const content = `${header}<< /Type /Pages /Kids [ ${first.objectNumber} 0 R ] /Count 1 >>`;
  const stream = `${doc.context.largestObjectNumber + 1} 0 obj\n`
    + `<< /Type /ObjStm /N 1 /First ${header.length} /Length ${content.length} >>\n`
    + `stream\n${content}\nendstream\nendobj\n`
    + `${doc.context.largestObjectNumber + 2} 0 obj\n`
    + `<< /Type /XRef /Size 1 /W [ 1 1 1 ] >>\nendobj\n`;
  const xref = text.lastIndexOf('\nxref\n') + 1;  // not the one of startxref
  const resaved = text.slice(0, xref) + stream + text.slice(xref)
    .replace(/startxref\s+\d+/, `startxref\n${xref + stream.length}`);
  return Uint8Array.from(resaved, (c) => c.charCodeAt(0));
}

/** A pdf of `pages` blank letter pages, as bytes. */
async function pdfBytes(pages: number): Promise<Uint8Array<ArrayBuffer>> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    doc.addPage([612, 792]);
  }
  return (await doc.save()) as Uint8Array<ArrayBuffer>;
}

function dataUri(bytes: Uint8Array): string {
  let binary = '';
  bytes.forEach((b) => { binary += String.fromCharCode(b); });
  return 'data:application/pdf;base64,' + btoa(binary);
}

/** A zip holding `files` (name -> content), as a File the dialog can take. */
async function zipFile(files: Record<string, Uint8Array | string>): Promise<File> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content);
  }
  return new File([await zip.generateAsync({ type: 'blob' })], 'back.zip');
}

/** Read back the `file` part of the form sent to documents/replace. */
async function sentZip(form: FormData): Promise<JSZip> {
  return JSZip.loadAsync(form.get('file') as File);
}

describe('PdfManagementDialogComponent export and import', () => {
  let component: PdfManagementDialogComponent;
  let http: HttpTestingController;
  let notification: jasmine.SpyObj<NotificationService>;
  let dialogRef: jasmine.SpyObj<MatDialogRef<any>>;
  let docService: jasmine.SpyObj<DocumentsService>;
  let data: any;
  let savedBlobs: Blob[];
  let downloads: string[];

  beforeEach(() => {
    notification = notificationSpy();
    dialogRef = dialogRefSpy();
    docService = jasmine.createSpyObj<DocumentsService>('DocumentsService', ['getPdfSource', 'getAvailablePdfSource']);
    data = {
      jobId: 'job', index: '1', jobName: 'Exam', nPagesPerQuestion: [['Q1', 1], ['Q2', 2]],
      nMaxPointsPerQuestion: new Map([['Q1', 10], ['Q2', 12]]), bonusEnabledMap: new Map(),
      examsList: [], allExamsList: [], offlineCopies: new Map(),
    };
    TestBed.configureTestingModule({
      declarations: [PdfManagementDialogComponent],
      imports: MATERIAL_MODULES,
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: NotificationService, useValue: notification },
        { provide: MatDialogRef, useValue: dialogRef },
        { provide: UserService, useValue: userServiceStub() },
        { provide: DocumentsService, useValue: docService },
        { provide: MAT_DIALOG_DATA, useValue: data },
      ],
    });
    component = TestBed.createComponent(PdfManagementDialogComponent).componentInstance;
    http = TestBed.inject(HttpTestingController);

    // the failures below are logged on top of the notification the user sees
    spyOn(console, 'error');
    spyOn(console, 'warn');

    // file-saver hands the zip to an anchor it clicks: keep the blob, skip the download
    savedBlobs = [];
    downloads = [];
    const createObjectURL = URL.createObjectURL.bind(URL);
    spyOn(URL, 'createObjectURL').and.callFake((blob: Blob) => {
      savedBlobs.push(blob);
      return createObjectURL(blob);
    });
    spyOn(HTMLAnchorElement.prototype, 'dispatchEvent').and.callFake(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
      return true;
    });
  });

  afterEach(() => http.verify());

  async function exportZip(): Promise<JSZip> {
    await component.downloadAllFilesAsZip();
    await waitUntil(() => downloads.length > 0);
    return JSZip.loadAsync(savedBlobs.at(-1));
  }

  it('exports the copies of each question merged in batches with a grades csv', async () => {
    const page = URL.createObjectURL(new Blob([await pdfBytes(1)], { type: 'application/pdf' }));
    docService.getPdfSource.and.resolveTo({ url: page } as any);
    data.examsList = [
      { document_index: 0, question: 'Q1', filename: 'Q1_0', status: 'VALIDATED', grade: 7 },
      { document_index: 1, question: 'Q1', filename: 'Q1_1', status: 'TO VALIDATE' },
      { document_index: 2, question: 'Q1', filename: 'Q1_2', status: 'NOT READY' },
    ];
    component.maxCopiesPerPdf = 1;
    component.csvSeparator = ';';

    const zip = await exportZip();

    expect(downloads).toEqual(['Exam_Q1.zip']);
    expect(Object.keys(zip.files).sort()).toEqual(['Q1/', 'Q1/Q1.pdf', 'Q1/Q1_1.pdf', 'Q1/notes.csv']);
    const csv = await zip.file('Q1/notes.csv').async('string');
    expect(csv).toBe('Fichier;Index;Note\r\nQ1.pdf;0;7\r\nQ1_1.pdf;1;\r\n');
    // the copy that is not ready is neither fetched nor exported
    expect(docService.getPdfSource).toHaveBeenCalledTimes(2);
    expect(docService.getPdfSource).toHaveBeenCalledWith('job', 0, false, undefined, -1);
    const first = await PDFDocument.load(await zip.file('Q1/Q1.pdf').async('arraybuffer'));
    expect(first.getSubject()).toBe('Q1.pdf');
    expect(first.getPageCount()).toBe(1);
    expect(component.percentageDone).toBe(100);
    expect(component.processing).toBeFalse();
    expect(notification.showSuccess).toHaveBeenCalledWith('Téléchargement terminé!', 'Success');
    expect(dialogRef.close).toHaveBeenCalledWith({ hasDownloadedZip: true });
  });

  it('exports offline copies from the local store and names the zip after the task', async () => {
    data.index = 'Tout sélectionner';
    data.offlineCopies.set(4, { file64: dataUri(await pdfBytes(2)) });
    data.examsList = [{ document_index: 4, question: 'Q2', filename: 'Q2_4', status: 'VALIDATED', offline: true }];

    const zip = await exportZip();

    expect(downloads).toEqual(['Exam.zip']);
    expect(docService.getPdfSource).not.toHaveBeenCalled();
    const merged = await PDFDocument.load(await zip.file('Q2/Q2.pdf').async('arraybuffer'));
    expect(merged.getPageCount()).toBe(2);
  });

  it('stops the export when an offline copy is nowhere to be found', async () => {
    data.examsList = [{ document_index: 9, question: 'Q1', filename: 'Q1_9', status: 'VALIDATED', offline: true }];
    docService.getAvailablePdfSource.and.returnValue(undefined);

    await component.downloadAllFilesAsZip();

    expect(notification.showError).toHaveBeenCalledWith('Copie 9 introuvable hors ligne.', 'Erreur');
    expect(component.processing).toBeFalse();
    expect(downloads).toEqual([]);
    expect(dialogRef.close).not.toHaveBeenCalled();
  });

  // The whole round trip: what the export produced, sent back unchanged, is
  // split into one pdf per copy and replaces them with the csv grades.
  it('splits an exported zip back into its copies and uploads them with the grades', async () => {
    const page = URL.createObjectURL(new Blob([await pdfBytes(1)], { type: 'application/pdf' }));
    docService.getPdfSource.and.resolveTo({ url: page } as any);
    const copies = [
      { document_index: 0, question: 'Q1', filename: 'Q1_0', status: 'TO VALIDATE' },
      { document_index: 1, question: 'Q1', filename: 'Q1_1', status: 'TO VALIDATE' },
      { document_index: 2, question: 'Q1', filename: 'Q1_2', status: 'TO VALIDATE' },
    ];
    data.examsList = copies;
    data.allExamsList = copies;
    component.maxCopiesPerPdf = 2;  // Q1.pdf holds two copies, Q1_1.pdf the third
    const exported = await exportZip();
    exported.file('Q1/notes.csv', 'Fichier,Index,Note\nQ1.pdf,0,8\nQ1.pdf,1,\nQ1_1.pdf,2,4.5\n');
    exported.file('__MACOSX/Q1/._Q1.pdf', 'resource fork');
    const back = new File([await exported.generateAsync({ type: 'blob' })], 'back.zip');
    component.readGrades = false;

    component.onFileSelected({ target: { files: [back] } });
    const req = await waitForUpload();

    const form = req.request.body as FormData;
    expect(form.get('job_id')).toBe('job');
    expect(form.get('user_id')).toBe('alice');
    expect(JSON.parse(form.get('grades') as string)).toEqual({ 0: 8, 2: 4.5 });
    expect(form.get('questions')).toBe('true');
    expect(form.get('read_grades')).toBe('false');
    const split = await sentZip(form);
    expect(Object.keys(split.files).sort()).toEqual(['Q1_0.pdf', 'Q1_1.pdf', 'Q1_2.pdf']);
    const copy = await PDFDocument.load(await split.file('Q1_2.pdf').async('arraybuffer'));
    expect(copy.getPageCount()).toBe(1);
    // the markers the export added are stripped from the pages sent back
    const annots = copy.getPages()[0].node.lookup(PDFName.of('Annots')) as PDFArray;
    expect(annots.size()).toBe(0);
    expect(copies[0]['grade']).toBe(8);
    expect(copies[0].status).toBe('VALIDATED');
    expect(copies[1]['grade']).toBeUndefined();
    expect(component.info).toBe('Uploading (4/4)');

    req.event({ type: HttpEventType.UploadProgress, loaded: 3, total: 4 });
    expect(component.percentageDone).toBe(75);
    req.flush({ response: 'OK', skipped_questions: ['Q2'] });
    expect(notification.showWarning).toHaveBeenCalledWith(jasmine.stringContaining('Q2'), 'Attention');
    expect(notification.showSuccess).toHaveBeenCalledWith('Fichiers remplacés avec succès!', 'Succès');
    expect(dialogRef.close).toHaveBeenCalledWith({ hasUploadedZip: true });
    expect(component.processing).toBeFalse();
  });

  async function waitForUpload() {
    await waitUntil(() => matchReplace().length > 0);
    return matchReplace()[0];
  }

  let pending: any[] = [];
  function matchReplace() {
    pending = pending.concat(http.match((r) => r.url.endsWith('documents/replace')));
    return pending;
  }

  beforeEach(() => { pending = []; });

  /** A pdf of `pages` pages as the export writes it: subject, markers. */
  async function exportedPdf(name: string, pages: number, order?: number[]): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pages; i++) {
      doc.addPage([612, 792]);
      component.addAnnotation(doc, i);
    }
    doc.setSubject(name);
    if (!order) {
      return doc.save();
    }
    const shuffled = await PDFDocument.create();
    (await shuffled.copyPages(doc, order)).forEach((p) => shuffled.addPage(p));
    shuffled.setSubject(name);
    return shuffled.save();
  }

  it('names the ignored pdf that does not match a question and takes a drop on the zone', async () => {
    data.allExamsList = [{ document_index: 5, question: 'Q2', filename: 'Q2_5', status: 'TO VALIDATE' }];
    const back = await zipFile({ 'Q2/Q2.pdf': await exportedPdf('Q2.pdf', 2), 'readme.pdf': await pdfBytes(1) });
    const event = { preventDefault: jasmine.createSpy('preventDefault'), dataTransfer: { files: [back] } } as any;

    component.onDrop(event);
    const req = await waitForUpload();

    expect(event.preventDefault).toHaveBeenCalled();
    expect(notification.showError).toHaveBeenCalledWith(
      'Ignoring this pdf document name that does not match a question: readme.pdf.', 'Warning');
    const split = await sentZip(req.request.body);
    expect(Object.keys(split.files)).toEqual(['Q2_5.pdf']);
    expect((await PDFDocument.load(await split.file('Q2_5.pdf').async('arraybuffer'))).getPageCount()).toBe(2);
    expect(req.request.body.get('read_grades')).toBe('true');
    req.flush({ response: 'OK' });
    expect(notification.showWarning).not.toHaveBeenCalled();
  });

  it('ignores a drop or a selection without a file and lets the drag through', () => {
    const upload = spyOn(component, 'uploadZipFile');
    component.onDrop({ preventDefault: () => {}, dataTransfer: { files: [] } } as any);
    component.onFileSelected({ target: { files: [] } });
    const over = { preventDefault: jasmine.createSpy('preventDefault') } as any;
    component.onDragOver(over);
    expect(over.preventDefault).toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it('replaces nothing when the pages sent back do not match the copies of the question', async () => {
    data.allExamsList = [
      { document_index: 0, question: 'Q1', filename: 'Q1_0' },
      { document_index: 1, question: 'Q1', filename: 'Q1_1' },
      { document_index: 2, question: 'Q3', filename: 'Q3_2' },
      { document_index: 3, question: 'Q1', filename: 'Q1_3' },
    ];
    // the first copy used to be replaced, and the others left with a warning
    await component.uploadZipFile(await zipFile({ 'Q1.pdf': await exportedPdf('Q1.pdf', 1) }));

    expect(notification.showError).toHaveBeenCalledWith(
      jasmine.stringContaining("Q1 a 1 page(s) au lieu de 3 (3 copies de 1 page(s))"), 'Erreur');
    expect(matchReplace()).toEqual([]);
    expect(component.processing).toBeFalse();
    expect(dialogRef.close).not.toHaveBeenCalled();
  });

  it('replaces nothing when pdf.js reads the annotations of a page differently', async () => {
    data.allExamsList = [0, 1].map((i) => ({ document_index: i, question: 'Q1', filename: `Q1_${i}` }));
    // the grader's note on page 2, which pdf-lib would have missed
    const read = spyOn(component, 'readWithPdfjs').and.resolveTo(['Text', 'Ink+Text']);
    await component.uploadZipFile(await zipFile({ 'Q1.pdf': await exportedPdf('Q1.pdf', 2) }));

    expect(read).toHaveBeenCalledTimes(1);
    expect(notification.showError).toHaveBeenCalledWith(
      jasmine.stringContaining('Q1.pdf ne se lit pas correctement (les annotations de la page 2'), 'Erreur');
    expect(matchReplace()).toEqual([]);
    expect(component.processing).toBeFalse();
  });

  it('goes on when pdf.js reads the same pages and annotations', async () => {
    data.allExamsList = [0, 1].map((i) => ({ document_index: i, question: 'Q1', filename: `Q1_${i}` }));
    spyOn(component, 'readWithPdfjs').and.resolveTo(['Text', 'Text']);  // the markers
    await component.uploadZipFile(await zipFile({ 'Q1.pdf': await exportedPdf('Q1.pdf', 2) }));
    const req = await waitForUpload();

    expect(Object.keys((await sentZip(req.request.body)).files)).toEqual(['Q1_0.pdf', 'Q1_1.pdf']);
    expect(notification.showError).not.toHaveBeenCalled();
    req.flush({ response: 'OK' });
  });

  it('reads the pages of a pdf an editor saved again over the export', async () => {
    data.allExamsList = [0, 1, 2].map((i) => ({ document_index: i, question: 'Q1', filename: `Q1_${i}` }));
    await component.uploadZipFile(await zipFile({ 'Q1.pdf': await editorResaved(await exportedPdf('Q1.pdf', 3)) }));
    const req = await waitForUpload();

    // pdf-lib took the stale page tree and saw one page of the three
    expect(Object.keys((await sentZip(req.request.body)).files)).toEqual(['Q1_0.pdf', 'Q1_1.pdf', 'Q1_2.pdf']);
    expect(notification.showError).not.toHaveBeenCalled();
    req.flush({ response: 'OK' });
  });

  it('refuses a pdf whose name no longer matches the one it was exported under', async () => {
    await component.uploadZipFile(await zipFile({ 'Q1.pdf': await exportedPdf('Q1_1.pdf', 1) }));

    expect(notification.showError).toHaveBeenCalledWith(
      jasmine.stringContaining('Q1.pdf instead of Q1_1.pdf'), 'Error');
    expect(component.processing).toBeFalse();
    expect(matchReplace()).toEqual([]);
  });

  it('stops and replaces nothing when the user cancels the reordering', async () => {
    const ask = spyOn(component, 'askReorder').and.resolveTo('cancel');
    await component.uploadZipFile(await zipFile({ 'Q2.pdf': await exportedPdf('Q2.pdf', 2, [1, 0]) }));

    expect(ask).toHaveBeenCalledWith([{
      label: 'Q2.pdf : 2 page(s) déplacée(s) sur 2',
      items: ['La page 1 est la page 2 (1e copie du fichier, page 2/2).',
        'La page 2 est la page 1 (1e copie du fichier, page 1/2).'],
    }]);
    expect(notification.showInfo).toHaveBeenCalledWith('Import annulé : rien n\'a été remplacé.', 'Information');
    expect(downloads).toEqual([]);
    expect(component.processing).toBeFalse();
    expect(matchReplace()).toEqual([]);
  });

  /** A zip of three pdfs of Q2 (copies of two pages, numbered from 10 in the
   *  csv): Q2.pdf with its first and last page swapped, Q2_1.pdf with its two
   *  pages swapped, Q2_2.pdf in order. */
  async function shuffledZip(): Promise<{ file: File, csv: string }> {
    data.allExamsList = Array.from({length: 8}, (_, i) =>
      ({ document_index: 10 + i, question: 'Q2', filename: `Q2_${10 + i}` }));
    const csv = 'Fichier,Index,Note\n' + [0, 1, 2, 3, 4, 5].map((i) => `Q2.pdf,${10 + i},\n`).join('')
      + 'Q2_1.pdf,16,\nQ2_2.pdf,17,4\n';
    const order = [11, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 0];  // page 12 lands first
    const file = await zipFile({
      'Q2/Q2.pdf': await exportedPdf('Q2.pdf', 12, order),
      'Q2/Q2_1.pdf': await exportedPdf('Q2_1.pdf', 2, [1, 0]),
      'Q2/Q2_2.pdf': await exportedPdf('Q2_2.pdf', 2),
      'Q2/notes.csv': csv,
    });
    return { file, csv };
  }

  // Jean had to put the pages of a grader back in order by hand: every page
  // carries its number, so rmn can do it, and hand the zip back to be checked.
  it('hands back the whole zip with the shuffled pdfs in order, to check it', async () => {
    const { file, csv } = await shuffledZip();
    const ask = spyOn(component, 'askReorder').and.resolveTo('download');
    await component.uploadZipFile(file);
    await waitUntil(() => downloads.length > 0);

    const details = ask.calls.mostRecent().args[0];
    expect(details.map((d) => d.label)).toEqual([
      'Q2/Q2.pdf : 2 page(s) déplacée(s) sur 12',
      'Q2/Q2_1.pdf : 2 page(s) déplacée(s) sur 2',
    ]);
    // the copies are named by the number printed on them, from the csv
    expect(details[0].items).toEqual([
      'La page 1 est la page 12 (Copie 15, page 2/2).',
      'La page 12 est la page 1 (Copie 10, page 1/2).',
    ]);
    expect(downloads).toEqual(['back_ordonne.zip']);
    expect(matchReplace()).toEqual([]);
    expect(component.processing).toBeFalse();
    expect(notification.showInfo).toHaveBeenCalledWith(jasmine.stringContaining('back_ordonne.zip'), 'Information');

    const zip = await JSZip.loadAsync(savedBlobs.at(-1));
    expect(Object.keys(zip.files).filter((f) => !zip.files[f].dir).sort())
      .toEqual(['Q2/Q2.pdf', 'Q2/Q2_1.pdf', 'Q2/Q2_2.pdf', 'Q2/notes.csv']);
    expect(await zip.file('Q2/notes.csv').async('string')).toBe(csv);
    const first = await PDFDocument.load(await zip.file('Q2/Q2.pdf').async('arraybuffer'));
    expect(markerNumbers(first)).toEqual(Array.from({length: 12}, (_, k) => `Page${k + 1}`));
    expect(first.getSubject()).toBe('Q2.pdf');
    const second = await PDFDocument.load(await zip.file('Q2/Q2_1.pdf').async('arraybuffer'));
    expect(markerNumbers(second)).toEqual(['Page1', 'Page2']);

    // and the zip handed back goes through as is
    await component.uploadZipFile(new File([savedBlobs.at(-1)], 'back_ordonne.zip'));
    const req = await waitForUpload();
    expect(Object.keys((await sentZip(req.request.body)).files).length).toBe(8);
    expect(ask).toHaveBeenCalledTimes(1);
    req.flush({ response: 'OK' });
  });

  it('puts the shuffled pages back in order and imports the whole zip at once', async () => {
    const { file } = await shuffledZip();
    const ask = spyOn(component, 'askReorder').and.resolveTo('import');
    const read = spyOn(component, 'readWithPdfjs').and.callThrough();
    await component.uploadZipFile(file);
    const req = await waitForUpload();

    expect(ask).toHaveBeenCalledTimes(1);
    // one pass: each pdf is read once, and nothing is said twice
    expect(read).toHaveBeenCalledTimes(3);
    expect(downloads).toEqual([]);
    expect(component.percentageDone).toBe(0);  // reset for the upload, after 100 % of the processing
    const split = await sentZip(req.request.body);
    expect(Object.keys(split.files).sort()).toEqual(Array.from({length: 8}, (_, i) => `Q2_${10 + i}.pdf`).sort());
    // the csv of the zip still gives its grades
    expect(JSON.parse((req.request.body as FormData).get('grades') as string)).toEqual({ 17: 4 });
    expect(notification.showError).not.toHaveBeenCalled();
    req.flush({ response: 'OK' });
  });

  // "Page12" starts with "Page1": comparing the prefix accepted a page that had
  // moved, as soon as the merged document was ten pages long or more. A page
  // without a marker keeps the pages from being put back in order, so the
  // check of each page is the one that has to catch it.
  it('refuses a pdf whose marker only shares a prefix with the page', async () => {
    const ask = spyOn(component, 'askReorder');
    const order = [11, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 0];  // page 12 lands first
    const doc = await PDFDocument.load(await exportedPdf('Q2.pdf', 12, order));
    doc.addPage([612, 792]);
    await component.uploadZipFile(await zipFile({ 'Q2.pdf': await doc.save() }));

    expect(ask).not.toHaveBeenCalled();
    expect(notification.showError).toHaveBeenCalledWith(
      jasmine.stringContaining('pdf document Q2.pdf has been changed: page 1 is not at the right place'), 'Error');
    expect(matchReplace()).toEqual([]);
  });

  it('still refuses a pdf whose pages cannot be put back in order', async () => {
    const ask = spyOn(component, 'askReorder');
    const doc = await PDFDocument.load(await exportedPdf('Q2.pdf', 2, [1, 0]));
    doc.addPage([612, 792]);  // a page without a marker: no order to restore
    await component.uploadZipFile(await zipFile({ 'Q2.pdf': await doc.save() }));

    expect(ask).not.toHaveBeenCalled();
    expect(notification.showError).toHaveBeenCalledWith(
      jasmine.stringContaining('pdf document Q2.pdf has been changed: page 1 is not at the right place'), 'Error');
    expect(matchReplace()).toEqual([]);
  });

  it('shows the number of every page and removes it from the copies sent back', async () => {
    const page = URL.createObjectURL(new Blob([await pdfBytes(2)], { type: 'application/pdf' }));
    docService.getPdfSource.and.resolveTo({ url: page } as PDFSource);
    const copies = [0, 1].map((i) => ({ document_index: i, question: 'Q2', filename: `Q2_${i}`, status: 'TO VALIDATE' }));
    data.examsList = copies;
    data.allExamsList = copies;
    const exported = await exportZip();
    const merged = await PDFDocument.load(await exported.file('Q2/Q2.pdf').async('arraybuffer'));
    expect(merged.getPages().map((p) => stampTexts(p))).toEqual([['Page 1'], ['Page 2'], ['Page 3'], ['Page 4']]);

    // a note of the grader in a FreeText annotation, which must stay
    const graded = await PDFDocument.load(await exported.file('Q2/Q2.pdf').async('arraybuffer'));
    const note = graded.context.register(graded.context.obj({
      Type: 'Annot', Subtype: 'FreeText', Rect: [10, 10, 60, 30], Contents: PDFString.of('8/10'),
    }));
    (graded.getPages()[0].node.lookup(PDFName.of('Annots')) as PDFArray).push(note);
    exported.file('Q2/Q2.pdf', await graded.save());
    component.readGrades = false;
    component.onFileSelected({ target: { files: [new File([await exported.generateAsync({ type: 'blob' })], 'b.zip')] } });
    const req = await waitForUpload();

    const split = await sentZip(req.request.body);
    const first = await PDFDocument.load(await split.file('Q2_0.pdf').async('arraybuffer'));
    expect(stampTexts(first.getPages()[0])).toEqual(['8/10']);
    expect(stampTexts(first.getPages()[1])).toEqual([]);
    req.flush({ response: 'OK' });
  });

  it('warns once for a document whose markers are signed by someone else', async () => {
    data.allExamsList = [{ document_index: 0, question: 'Q2', filename: 'Q2_0', status: 'TO VALIDATE' }];
    const back = await resignMarkers(await exportedPdf('Q2.pdf', 2), () => PDFString.of('Aperçu'));
    await component.uploadZipFile(await zipFile({ 'Q2.pdf': back }));
    const req = await waitForUpload();

    expect(notification.showWarning).toHaveBeenCalledTimes(1);
    expect(notification.showWarning).toHaveBeenCalledWith(
      jasmine.stringContaining('The marker of Q2.pdf is no longer signed by RMN on page 1, 2 (2 of 2)'), 'Warning');
    expect(notification.showError).not.toHaveBeenCalled();
    // the markers are still removed from the copies sent back
    const split = await sentZip(req.request.body);
    const copy = await PDFDocument.load(await split.file('Q2_0.pdf').async('arraybuffer'));
    expect((copy.getPages()[0].node.lookup(PDFName.of('Annots')) as PDFArray).size()).toBe(0);
    req.flush({ response: 'OK' });
  });

  it('names only the first pages of a document signed by someone else', async () => {
    data.allExamsList = Array.from({length: 6}, (_, i) =>
      ({ document_index: i, question: 'Q2', filename: `Q2_${i}`, status: 'TO VALIDATE' }));
    const back = await resignMarkers(await exportedPdf('Q2.pdf', 12), () => PDFString.of('Aperçu'));
    await component.uploadZipFile(await zipFile({ 'Q2.pdf': back }));
    const req = await waitForUpload();

    expect(notification.showWarning).toHaveBeenCalledTimes(1);
    expect(notification.showWarning).toHaveBeenCalledWith(
      jasmine.stringContaining('on page 1, 2, 3, 4, 5, ... (12 of 12)'), 'Warning');
    req.flush({ response: 'OK' });
  });

  it('refuses a question whose number of pages the task does not know', async () => {
    await component.uploadZipFile(await zipFile({ 'Q7.pdf': await exportedPdf('Q7.pdf', 1) }));

    expect(notification.showError).toHaveBeenCalledWith('Nombre de pages inconnu pour Q7.', 'Erreur');
    expect(component.processing).toBeFalse();
    expect(matchReplace()).toEqual([]);
  });

  it('flags the copies whose pages lost their marker and goes on with the others', async () => {
    data.allExamsList = [{ document_index: 0, question: 'Q1', filename: 'Q1_0' }];
    // a page without any annotation: checking its marker throws
    await component.uploadZipFile(await zipFile({ 'Q1.pdf': await (async () => {
      const doc = await PDFDocument.create();
      doc.addPage();
      doc.setSubject('Q1.pdf');
      return doc.save();
    })() }));
    const req = await waitForUpload();

    expect(notification.showWarning).toHaveBeenCalledWith(
      'The Q1 have errors on copies: 1. Check them.', 'Warning');
    req.flush({ response: 'OK' });
  });

  it('replaces nothing when a pdf of the zip cannot be read', async () => {
    data.allExamsList = [0, 1, 2].map((d) => ({ document_index: d, question: 'Q1', filename: `Q1_${d}` }));
    await component.uploadZipFile(await zipFile({
      'Q1.pdf': await exportedPdf('Q1.pdf', 1),
      'Q1_1.pdf': 'not a pdf',
      'Q1_2.pdf': await exportedPdf('Q1_2.pdf', 1),
    }));

    expect(notification.showError).toHaveBeenCalledWith(
      jasmine.stringMatching(/^Error processing merged file: Q1_1\.pdf\. .*Nothing was replaced\.$/), 'Erreur');
    expect(component.processing).toBeFalse();
    expect(matchReplace()).toEqual([]);
  });

  it('replaces nothing when a batch is missing in the middle of a question', async () => {
    data.allExamsList = [0, 1, 2].map((d) => ({ document_index: d, question: 'Q1', filename: `Q1_${d}` }));
    await component.uploadZipFile(await zipFile({
      'Q1/Q1.pdf': await exportedPdf('Q1.pdf', 1),
      'Q1/Q1_2.pdf': await exportedPdf('Q1_2.pdf', 1),
    }));

    expect(notification.showError).toHaveBeenCalledWith(
      jasmine.stringMatching(/^The zip is missing Q1_1\.pdf: .*Nothing was replaced\.$/), 'Erreur');
    expect(component.processing).toBeFalse();
    expect(matchReplace()).toEqual([]);
  });

  /** Q1 pdfs of one page each, 500 + index points wide: which copy a page is. */
  async function copiesOfWidth(indices: number[]) {
    const sources = new Map<number, string>();
    for (const index of indices) {
      const doc = await PDFDocument.create();
      doc.addPage([500 + index, 792]);
      const bytes = (await doc.save()) as Uint8Array<ArrayBuffer>;
      sources.set(index, URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' })));
    }
    docService.getPdfSource.and.callFake(async (jobId, index) => ({ url: sources.get(index) } as any));
  }

  async function widthOf(form: FormData, name: string): Promise<number> {
    const copy = await PDFDocument.load(await (await sentZip(form)).file(name).async('arraybuffer'));
    return copy.getPages()[0].getWidth();
  }

  it('gives each copy its own pages back when the copies listed changed since the export', async () => {
    const copy = (d: number, extra = {}) => ({ document_index: d, question: 'Q1', filename: `Q1_${d}`, status: 'TO VALIDATE', ...extra });
    await copiesOfWidth([0, 2]);
    // exported from a list without copy 1 (another group, or deleted)
    data.examsList = [copy(0), copy(2)];
    const exported = await exportZip();
    exported.file('Q1/notes.csv', 'Fichier,Index,Note\nQ1.pdf,0,8\nQ1.pdf,2,5\n');
    // imported with copy 1 in the list: matching by position gave 2's page to 1
    data.allExamsList = [copy(0), copy(1), copy(2)];

    await component.uploadZipFile(new File([await exported.generateAsync({ type: 'blob' })], 'back.zip'));
    const req = await waitForUpload();

    expect(Object.keys((await sentZip(req.request.body)).files).sort()).toEqual(['Q1_0.pdf', 'Q1_2.pdf']);
    expect(await widthOf(req.request.body, 'Q1_2.pdf')).toBe(502);
    expect(JSON.parse(req.request.body.get('grades'))).toEqual({ 0: 8, 2: 5 });
    expect(notification.showWarning).not.toHaveBeenCalled();
    req.flush({ response: 'OK' });
  });

  it('keeps the pages of a copy deleted after the export, for a restore', async () => {
    data.allExamsList = [0, 1].map((d) => ({ document_index: d, question: 'Q1', filename: `Q1_${d}`, copy_deleted: d === 1 }));
    await component.uploadZipFile(await zipFile({
      'Q1/Q1.pdf': await exportedPdf('Q1.pdf', 2),
      'Q1/notes.csv': 'Fichier,Index,Note\nQ1.pdf,0,\nQ1.pdf,1,4\n',
    }));
    const req = await waitForUpload();
    expect(Object.keys((await sentZip(req.request.body)).files).sort()).toEqual(['Q1_0.pdf', 'Q1_1.pdf']);
    req.flush({ response: 'OK' });
  });

  it('without a csv, splits over the copies listed, the deleted ones left out as the export does', async () => {
    data.allExamsList = [0, 1, 2].map((d) => ({ document_index: d, question: 'Q1', filename: `Q1_${d}`, copy_deleted: d === 1 }));
    await component.uploadZipFile(await zipFile({ 'Q1/Q1.pdf': await exportedPdf('Q1.pdf', 2) }));
    const req = await waitForUpload();
    expect(Object.keys((await sentZip(req.request.body)).files).sort()).toEqual(['Q1_0.pdf', 'Q1_2.pdf']);
    req.flush({ response: 'OK' });
  });

  it('replaces nothing when the csv names a copy the task does not have', async () => {
    data.allExamsList = [{ document_index: 0, question: 'Q1', filename: 'Q1_0' }];
    await component.uploadZipFile(await zipFile({
      'Q1/Q1.pdf': await exportedPdf('Q1.pdf', 2),
      'Q1/notes.csv': 'Fichier,Index,Note\nQ1.pdf,0,1\nQ1.pdf,5,2\n',
    }));
    expect(notification.showError).toHaveBeenCalledWith(jasmine.stringContaining('index 5'), 'Erreur');
    expect(component.processing).toBeFalse();
    expect(matchReplace()).toEqual([]);
  });

  it('reports a file that is not a zip', async () => {
    await component.uploadZipFile(new File(['plain text'], 'notes.txt'));

    expect(notification.showError).toHaveBeenCalledWith('Erreur lors du traitement du fichier zip', 'Erreur');
    expect(component.processing).toBeFalse();
  });

  it('reports an empty csv', async () => {
    expect(await component.parseCSVGrades('notes.csv', new Blob(['']), {})).toBe(-1);
    expect(notification.showError).toHaveBeenCalledWith('Csv file (notes.csv) is empty.', 'Erreur!');
  });

  it('shows the progress overlay and the step while processing', () => {
    const fixture = TestBed.createComponent(PdfManagementDialogComponent);
    fixture.componentInstance.processing = true;
    fixture.componentInstance.info = 'Splitting (3/4)';
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('mat-spinner')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.files-uploading-steps').textContent).toContain('Splitting (3/4)');
  });
});
