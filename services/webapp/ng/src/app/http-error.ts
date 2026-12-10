import { HttpErrorResponse } from '@angular/common/http';

/** Why a request failed, in French, for the user: the server's own reason
 *  when it gave one (`{"response": "Error: ..."}`), otherwise what the HTTP
 *  status means. An error thrown before any request (an Error) gives its
 *  message. Undefined when nothing useful is known. */
export function failureReason(error: unknown): string | undefined {
  if (error instanceof HttpErrorResponse) {
    const body = error.error as { response?: unknown } | null;
    if (typeof body?.response === 'string' && body.response.trim()) {
      return body.response.replace(/^Error:\s*/i, '').trim();
    }
    switch (error.status) {
      case 0:
        return "le serveur est injoignable (connexion interrompue ?).";
      case 401:
        return "la session a expiré, veuillez vous reconnecter.";
      case 403:
        return "accès refusé.";
      case 413:
        return "les fichiers dépassent la taille maximale acceptée par le serveur.";
      case 502:
      case 503:
      case 504:
        return "le serveur n'a pas répondu à temps, veuillez réessayer.";
      default:
        return error.status ? `erreur du serveur (HTTP ${error.status}).` : undefined;
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return undefined;
}

/** `summary`, followed by the reason of `error` when there is one. */
export function failureMessage(summary: string, error: unknown): string {
  const reason = failureReason(error);
  return reason ? `${summary} : ${reason}` : `${summary}.`;
}
