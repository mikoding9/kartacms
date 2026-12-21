/**
 * A fake XMLHttpRequest for the upload tests: each `send` calls `respond`, which
 * decides the answer. Requests answer on a later tick, so cancelling in between works.
 */

export interface FakeXhrReply {
  status?: number;
  etag?: string | null;
  /** Fail like a network error instead of answering. */
  network?: boolean;
  /** Never answer (until aborted). */
  hang?: boolean;
}

export interface FakeXhrRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Blob;
  aborted: boolean;
}

export function createFakeXhr(respond: (request: FakeXhrRequest) => FakeXhrReply = () => ({})) {
  const requests: FakeXhrRequest[] = [];

  class FakeXhr {
    status = 0;
    upload: { onprogress: ((event: { loaded: number; total: number }) => void) | null } = {
      onprogress: null,
    };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    onabort: (() => void) | null = null;
    private request: FakeXhrRequest = {
      method: "",
      url: "",
      headers: {},
      body: new Blob(),
      aborted: false,
    };
    private etag: string | null = null;
    private finished = false;

    open(method: string, url: string) {
      this.request = { ...this.request, method, url };
    }
    setRequestHeader(name: string, value: string) {
      this.request.headers[name] = value;
    }
    getResponseHeader(name: string) {
      return name.toLowerCase() === "etag" ? this.etag : null;
    }
    send(body: Blob) {
      this.request.body = body;
      requests.push(this.request);
      const reply = respond(this.request);
      if (reply.hang) return;
      setTimeout(() => {
        if (this.finished) return;
        this.finished = true;
        if (reply.network) {
          this.onerror?.();
          return;
        }
        this.upload.onprogress?.({ loaded: Math.floor(body.size / 2), total: body.size });
        this.status = reply.status ?? 200;
        this.etag = reply.etag === undefined ? `"etag:${this.request.url}"` : reply.etag;
        this.onload?.();
      }, 0);
    }
    abort() {
      if (this.finished) return;
      this.finished = true;
      this.request.aborted = true;
      this.onabort?.();
    }
  }

  return {
    requests,
    createXhr: () => new FakeXhr() as unknown as XMLHttpRequest,
    Xhr: FakeXhr as unknown as typeof XMLHttpRequest,
  };
}
