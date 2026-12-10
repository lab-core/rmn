import { Injectable } from '@angular/core'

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

  /** Keep the count of questions; anything but a number means it is unknown. */
  setNQuestions(nQuestions: number | null | undefined) {
    this.nQuestions = typeof nQuestions === 'number' ? nQuestions : null;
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
