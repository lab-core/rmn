import { HttpClient } from '@angular/common/http';
import { AfterViewInit, Component, ElementRef, NgZone, OnInit, ChangeDetectionStrategy, ViewChild } from '@angular/core';
import { Router } from '@angular/router';
import { SocketHandler, SocketService } from 'src/app/services/socket.service';
import { TemplateService } from 'src/app/services/template.service';
import { RectangleService, isZone, noZone } from 'src/app/services/drawing/rectangle.service';
import { SelectionService } from 'src/app/services/drawing/selection.service';
import { EraserService } from 'src/app/services/drawing/eraser.service';
import { NotificationService } from 'src/app/services/notification.service';
import { UserService } from 'src/app/services/user.service';
import { SERVER_URL } from 'src/app/utils';
import { first } from 'rxjs/operators';

@Component({
    selector: 'app-template-editor',
    templateUrl: './template-editor.component.html',
    styleUrls: ['./template-editor.component.css'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class TemplateEditorComponent implements OnInit, AfterViewInit {
  // static: the canvas is always in the template, so it is resolved before ngOnInit
  @ViewChild('cv', { static: true }) canvasRef: ElementRef<HTMLCanvasElement>;
  // the frame of the page: given the page's proportions once it is loaded
  @ViewChild('page', { static: true }) pageRef: ElementRef<HTMLElement>;

  templateName: string = 'Template';
  toolType: string = 'rectangle';
  rectangleType: string = 'identification';

  identificationActive : boolean = true;
  questionsActive : boolean = false;
  disabled: boolean = false;
  // an example template, or one of another user: shown, never edited
  locked: boolean = false;
  // null while unknown: shown as a dash, not as 0 questions
  nQuestions: number | null = null;

  constructor(
    public templateService : TemplateService,
    private http: HttpClient,
    private router: Router,
    private socketService: SocketService,
    private userService: UserService,
    private rectangleService : RectangleService,
    private selectionService : SelectionService,
    private notifyService : NotificationService,
    private eraserService : EraserService,
    private zone: NgZone) {
     }

  // redraws the zones when the page's frame changes size (the window, the
  // page's proportions once loaded, the narrow-screen column)
  private resizeObserver: ResizeObserver;
  private frameSize = '';
  // a redraw asked for during a drag waits for its end: it would drop the
  // zone being drawn or moved
  private redrawPending = false;
  // the pointer of the gesture in progress: a second finger is ignored
  private activePointer: number | null = null;

  ngOnInit(): void {
    if (!this.templateService.getUrl()) {
      this.reroute();
    } else {
      this.templateName = this.templateService.getName();
      this.rectangleService.initExistingRects();
      this.locked = this.templateService.getLocked();
      this.disabled = this.locked;
      this.nQuestions = this.templateService.getNQuestions();

      this.joinSocket();
      this.loadTemplate();
    }
  }

  private onTemplateRendered: SocketHandler;

  /** The number of questions as shown: a dash while it is unknown. */
  get nQuestionsLabel(): string {
    return this.nQuestions === null ? '—' : String(this.nQuestions);
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    if (this.templateService.getUrl()) {
      this.templateService.revokeUrl();
    }
    // this page's handler and room only: the socket stays open for the next page
    if (this.onTemplateRendered) {
      this.socketService.off('template_rendered', this.onTemplateRendered);
      this.socketService.leave(this.templateService.getId());
    }
  }


  async loadTemplate() {
    // Apply page dimensions to the `<canvas>` element.
    const canvas = this.canvasRef.nativeElement;
    const context = canvas.getContext("2d");

    const img = new Image();
    img.onload = () => {
      canvas.height = img.height;
      canvas.width = img.width;
      context.drawImage(img, 0, 0);
      // the page as it is, not stretched to the frame: the zones are kept in
      // percent of the page, so they land where they are drawn
      const frame = this.pageRef.nativeElement;
      frame.style.aspectRatio = `${img.width} / ${img.height}`;
      frame.style.setProperty('--page-ratio', String(img.width / img.height));
      // the frame's new size redraws the zones (ResizeObserver)
    };
    img.src = this.templateService.getUrl();
  }

  joinSocket() {
    this.socketService.join(this.templateService.getId());
    this.onTemplateRendered = async (data: any) => {
      data = JSON.parse(data);
      this.templateService.setNQuestions(data["n_questions"]);
      const formdata: FormData = new FormData();
      this.userService.addTokens(formdata);
      formdata.append('template_id', this.templateService.getId());
       this.http.post(`${SERVER_URL}templates/download`, formdata, {responseType: 'blob'}).pipe(first()).subscribe(async data => {
          const file = new File([data], this.templateService.getName());
          this.templateService.setFile(file);
          await this.templateService.createNewTemplate(file);
          this.nQuestions = this.templateService.getNQuestions();
          await this.loadTemplate();
          this.notifyService.showSuccess("Le template a été mis à jour.", "Rendu");
          this.disabled = this.templateService.getLocked();
      });
    };
    this.socketService.on('template_rendered', this.onTemplateRendered);
  }

  /** Draw the zones again at the size the page has now (they are in pixels
   *  on the page, and kept in percent), with the handles of the tool. */
  redrawZones(): void {
    const svg = document.getElementById('svg');
    if (!svg) return;
    if (this.activePointer !== null) {
      this.redrawPending = true;
      return;
    }
    this.redrawPending = false;
    svg.querySelectorAll('rect, circle').forEach(element => element.remove());
    this.rectangleService.initExistingRects();
    if (!this.locked) {
      this.onToolChange(this.toolType);
    }
  }

  ngAfterViewInit(): void {
    if (typeof ResizeObserver === 'undefined') return;
    // outside Angular: a resize changes no binding, only the svg
    this.zone.runOutsideAngular(() => {
      this.resizeObserver = new ResizeObserver(entries => {
        const { width, height } = entries[0].contentRect;
        const size = `${Math.round(width)}x${Math.round(height)}`;
        if (size !== this.frameSize) {
          const first = this.frameSize === '';
          this.frameSize = size;
          // the first size is the one the zones were drawn at (ngOnInit)
          if (!first) this.redrawZones();
        }
      });
      this.resizeObserver.observe(this.pageRef.nativeElement);
    });
    // (<HTMLElement>document.querySelector('#viewerContainer')).style.overflowY = "hidden";
  }

  onToolChange(value){
    if(value === 'rectangle'){
      this.rectangleService.init();
      this.selectionService.deleteControlPoints();
    } else if(value === 'selection'){
      this.selectionService.init();
    } else if(value === 'delete'){
      this.eraserService.init();
      this.selectionService.deleteControlPoints();
    }
  }

  setIdentificationRect(){
    this.identificationActive = true;
    this.questionsActive = false;
  }

  setQuestionsRect(){
    this.identificationActive = false;
    this.questionsActive = true;
  }

  /** Whether `event` belongs to the gesture in progress (or starts one):
   *  only the first pointer draws, a second finger is ignored. */
  private isGesturePointer(event: MouseEvent, starting = false): boolean {
    if (!(event instanceof PointerEvent)) return true;
    if (starting) {
      if (this.activePointer !== null || !event.isPrimary) return false;
      this.activePointer = event.pointerId;
      return true;
    }
    return this.activePointer === null || this.activePointer === event.pointerId;
  }

  /** The gesture is over: a redraw asked for meanwhile happens now. */
  private endGesture(event: MouseEvent): void {
    if (event instanceof PointerEvent && this.activePointer === event.pointerId) {
      this.activePointer = null;
      if (this.redrawPending) this.redrawZones();
    }
  }

  mouseDown(event: MouseEvent): void  {
    if (this.locked) return;
    if (!this.isGesturePointer(event, true)) return;
    // the drag goes on when the pointer leaves the page, until it is released
    if (event instanceof PointerEvent) {
      (event.currentTarget as Element)?.setPointerCapture?.(event.pointerId);
    }
    if (this.toolType === 'rectangle'){
      this.rectangleService.mouseDown(event, this.identificationActive);
    } else if(this.toolType === 'selection'){
      this.selectionService.mouseDown(event);
    } else if(this.toolType === 'delete'){
      this.eraserService.mouseDown(event);
    }
  }

  mouseMove(event: MouseEvent): void  {
    if (this.locked) return;
    if (!this.isGesturePointer(event)) return;
    if (this.toolType === 'rectangle'){
      this.rectangleService.mouseMove(event, this.identificationActive);
    } else if(this.toolType === 'selection'){
      this.selectionService.mouseMove(event);
    }
  }

  mouseUp(event: MouseEvent): void {
    if (this.locked) return;
    if (!this.isGesturePointer(event)) return;
    if (this.toolType === 'rectangle'){
      this.rectangleService.mouseUp(event, this.identificationActive);
    } else if(this.toolType === 'selection'){
      this.selectionService.mouseUp(event);
    }
    this.endGesture(event);
  }

  mouseLeave(event: MouseEvent): void {
    if (this.locked) return;
    if (!this.isGesturePointer(event)) return;
    if (this.toolType === 'rectangle'){
      this.rectangleService.mouseLeave(event, this.identificationActive);
    } else if(this.toolType === 'selection'){
      this.selectionService.mouseLeave(event);
    }
    this.endGesture(event);
  }

  showRectanglesNotificationError(){
    this.notifyService.showError(
      "Tracez au moins une zone : identification ou questions.", "Erreur");
  }

  showNameNotificationError(){
    this.notifyService.showError("Assurez-vous de remplir le champ du nom de template!", "Erreur");
  }

  showTemplateNotificationInfo(){
    this.notifyService.showInfo("Veuillez attendre le rendu maintenant.", "Sauvegardé");
  }

  confirm() {
    const identification = this.rectangleService.getIdentificationRectCoords();
    const questions = this.rectangleService.getQuestionsRectCoords();
    if (this.templateName.trim() === '') {
        this.showNameNotificationError();
    } else if (!isZone(identification) && !isZone(questions)) {
        // nothing to read on the page: the recogniser would fall back on
        // default boxes drawn for another page
        this.showRectanglesNotificationError();
    } else {
        const formdata: FormData = new FormData();
        this.userService.addTokens(formdata);
        formdata.append('template_name', this.templateName);
        // both zones, drawn or not: an erased zone sent as empty coordinates
        // clears it on the server, a zone left out kept the old one, drawn
        // again on the page by every render
        formdata.append('matricule_box', JSON.stringify(identification ?? noZone()));
        formdata.append('grade_box', JSON.stringify(questions ?? noZone()));

        formdata.append('template_id', this.templateService.getId());
        this.http.post<any>(`${SERVER_URL}templates/modify`, formdata).pipe(first()).subscribe(
            (data) => {
              this.disabled = true;
              // the zones changed: the count is unknown until the render
              this.templateService.setNQuestions(null);
              this.nQuestions = null;
              this.showTemplateNotificationInfo();
                // this.router.navigate(['/templates']);
            }
        );
    }
  }

  reroute(clear=false) {
    this.rectangleService.resetRects();
    if (clear) this.templateService.clear();
    this.router.navigate(['/templates']);
  }

}
