/** A stand-in for the XHR a streamed composer upload uses, for DOM tests: each
    request is held until the test settles it (`onerror`, or `responseText` and
    `onload`). `restore` puts the environment's own XHR back. */
export interface HeldUpload {
  url: string;
  body: unknown;
  status: number;
  responseText: string;
  onload?: () => void;
  onerror?: () => void;
}

export function failingUploads(): { requests: HeldUpload[]; restore(): void } {
  const globals = globalThis as Record<string, unknown>;
  const saved = globals.XMLHttpRequest;
  const requests: HeldUpload[] = [];
  globals.XMLHttpRequest = class implements HeldUpload {
    url = "";
    body: unknown;
    status = 200;
    responseText = "";
    timeout = 0;
    upload = {};
    onload?: () => void;
    onerror?: () => void;
    onabort?: () => void;
    open(_method: string, url: string) { this.url = url; }
    setRequestHeader() {}
    send(body: unknown) { this.body = body; requests.push(this); }
    abort() { this.onabort?.(); }
  };
  return {
    requests,
    restore() {
      if (saved === undefined) delete globals.XMLHttpRequest;
      else globals.XMLHttpRequest = saved;
    },
  };
}
