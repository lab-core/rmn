import { Injectable } from '@angular/core'

/** The number of questions of a template as the server gives it: 0 for a
 *  template without a questions zone (the render stores -1), null when it was
 *  never counted (its render was lost, or not done yet). */
export function templateQuestionCount(n: unknown): number | null {
  return typeof n === 'number' ? Math.max(n, 0) : null;
}

@Injectable({
  providedIn: 'root'
})
export class TemplateService {
  file: File;
  url: string;

  name: string;
  id: string;
  locked: boolean = false;
  // null while the count is unknown (not sent by the server)
  nQuestions: number | null = null;

  constructor() {
    this.id = localStorage.getItem('templateId');
  }

  clear() {
    this.id = undefined;
    this.name = undefined;
    this.locked = false;
    this.nQuestions = null;
    localStorage.removeItem('templateId');
  }

  async createNewTemplate(data: Blob) {
    this.revokeUrl();
    const url = window.URL.createObjectURL(data);
    this.url = url;
  }

  revokeUrl() {
    if (this.url) {
      URL.revokeObjectURL(this.url);
    }
  }

  setFile(file: File) {
    this.file = file;
  }

  getFile() {
    return this.file;
  }

  getUrl() {
    return this.url;
  }

  setName(name: string) {
    this.name = name;
  }

  getName() {
    return this.name;
  }

  setId(id: string) {
    this.id = id;
    localStorage.setItem('templateId', id);
  }

  getId() {
    return this.id;
  }

  /** Keep the count of questions, as read by templateQuestionCount. */
  setNQuestions(nQuestions: unknown) {
    this.nQuestions = templateQuestionCount(nQuestions);
  }

  getNQuestions(): number | null {
    return this.nQuestions;
  }

  setLocked(locked: boolean) {
    this.locked = locked;
  }

  getLocked() {
    return this.locked;
  }
}
