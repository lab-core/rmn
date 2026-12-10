import { HttpClient } from '@angular/common/http';
import { AfterViewInit, Component, ElementRef, HostListener, OnInit, ChangeDetectionStrategy, ViewChild } from '@angular/core';
import { Router } from '@angular/router';
import { SocketHandler, SocketService } from 'src/app/services/socket.service';
import { TemplateService } from 'src/app/services/template.service';
import { RectangleService } from 'src/app/services/drawing/rectangle.service';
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
  nQuestions: number = -1;

  constructor(
    public templateService : TemplateService,
    private http: HttpClient,
    private router: Router,
    private socketService: SocketService,
    private userService: UserService,
    private rectangleService : RectangleService,
    private selectionService : SelectionService,
    private notifyService : NotificationService,
    private eraserService : EraserService) {
     }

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

  ngOnDestroy(): void {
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
      this.pageRef.nativeElement.style.aspectRatio = `${img.width} / ${img.height}`;
      this.redrawZones();
    };
    img.src = this.templateService.getUrl();
  }

  joinSocket() {
    this.socketService.join(this.templateService.getId());
    this.onTemplateRendered = async (data: any) => {
      data = JSON.parse(data);
      this.templateService.setNQuestions(data["n_questions"] || 0);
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
  @HostListener('window:resize')
  redrawZones(): void {
    const svg = document.getElementById('svg');
    if (!svg) return;
    svg.querySelectorAll('rect, circle').forEach(element => element.remove());
    this.rectangleService.initExistingRects();
    if (!this.locked) {
      this.onToolChange(this.toolType);
    }
  }

  ngAfterViewInit(): void {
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

  mouseDown(event: MouseEvent): void  {
    if (this.locked) return;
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
    if (this.toolType === 'rectangle'){
      this.rectangleService.mouseMove(event, this.identificationActive);
    } else if(this.toolType === 'selection'){
      this.selectionService.mouseMove(event);
    }
  }

  mouseUp(event: MouseEvent): void {
    if (this.locked) return;
    if (this.toolType === 'rectangle'){
      this.rectangleService.mouseUp(event, this.identificationActive);
    } else if(this.toolType === 'selection'){
      this.selectionService.mouseUp(event);
    }
  }

  mouseLeave(event: MouseEvent): void {
    if (this.locked) return;
    if (this.toolType === 'rectangle'){
      this.rectangleService.mouseLeave(event, this.identificationActive);
    } else if(this.toolType === 'selection'){
      this.selectionService.mouseLeave(event);
    }
  }

  showRectanglesNotificationError(){
    this.notifyService.showError("Assurez-vous de définir le rectangle de notes.", "Erreur");
  }

  showNameNotificationError(){
    this.notifyService.showError("Assurez-vous de remplir le champ du nom de template!", "Erreur");
  }

  showTemplateNotificationInfo(){
    this.notifyService.showInfo("Veuillez attendre le rendu maintenant.", "Sauvegardé");
  }

  confirm() {
    if (this.templateName.trim() === '') {
        this.showNameNotificationError();
    } else {
        const formdata: FormData = new FormData();
        this.userService.addTokens(formdata);
        formdata.append('template_name', this.templateName);
        formdata.append('matricule_box', JSON.stringify(this.rectangleService.getIdentificationRectCoords()));

        const questionsRectCoords = this.rectangleService.getQuestionsRectCoords();
        if (questionsRectCoords && questionsRectCoords.x1 != null) {
            formdata.append('grade_box', JSON.stringify(questionsRectCoords));
        }

        formdata.append('template_id', this.templateService.getId());
        this.http.post<any>(`${SERVER_URL}templates/modify`, formdata).pipe(first()).subscribe(
            (data) => {
              this.disabled = true;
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
