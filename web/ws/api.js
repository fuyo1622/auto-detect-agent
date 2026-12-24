// Talking to the PC: JSON requests, file uploads, images, and the workspace's live event stream.
// The phone's device token (from pairing) is sent as a Bearer token; the PC's own dashboard needs none.
export const TOKEN_KEY = 'agentMonitor.token';

export function token() {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function headers(extra = {}) {
  const h = { 'X-Agent-Client': 'workspace', ...extra };
  const t = token();
  if (t) h.Authorization = `Bearer ${t}`;
  return h;
}

export class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: headers(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch {
    throw new ApiError('Can’t reach the PC.', 0, 'offline');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error || `The PC answered ${res.status}.`, res.status, data.code);
  return data;
}

/** Sends a file as the raw request body. */
export async function upload(path, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', path);
    for (const [k, v] of Object.entries(headers({ 'Content-Type': file.type || 'application/octet-stream' }))) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new ApiError(data.error || `The PC answered ${xhr.status}.`, xhr.status, data.code));
    };
    xhr.onerror = () => reject(new ApiError('Can’t reach the PC.', 0, 'offline'));
    xhr.send(file);
  });
}

const blobs = new Map();
/** Images need the token too, so they are fetched and shown from a blob: URL. */
export async function blobUrl(path) {
  if (blobs.has(path)) return blobs.get(path);
  const p = fetch(path, { headers: headers() }).then(async (r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return URL.createObjectURL(await r.blob());
  });
  blobs.set(path, p);
  p.catch(() => blobs.delete(path));
  return p;
}

export async function download(path, filename) {
  const r = await fetch(path, { headers: headers() });
  if (!r.ok) throw new ApiError(`The PC answered ${r.status}.`, r.status);
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/**
 * The live event stream (Server-Sent Events read through fetch, so the token can be sent).
 * Reconnects by itself and asks for the events it missed; `onReset` means "reload what you show".
 */
export class LiveStream {
  constructor({ onEvent, onReset, onState }) {
    this.onEvent = onEvent;
    this.onReset = onReset;
    this.onState = onState;
    this.epoch = null;
    this.seq = 0;
    this.ctrl = null;
    this.delay = 1000;
    this.timer = null;
    this.stopped = true;
  }

  start(epoch, seq) {
    if (epoch) this.epoch = epoch;
    if (seq !== undefined) this.seq = seq;
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.ctrl?.abort();
  }

  reconnectNow() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.ctrl?.abort();
    this.delay = 1000;
    this.connect();
  }

  async connect() {
    if (this.stopped) return;
    this.ctrl?.abort();
    const ctrl = new AbortController();
    this.ctrl = ctrl;
    this.onState?.('connecting');
    const q = new URLSearchParams();
    if (this.epoch) {
      q.set('epoch', this.epoch);
      q.set('since', String(this.seq));
    }
    try {
      const res = await fetch(`/api/ws/events?${q}`, { headers: headers(), signal: ctrl.signal, cache: 'no-store' });
      if (!res.ok || !res.body) throw new ApiError(`HTTP ${res.status}`, res.status);
      this.onState?.('live');
      this.delay = 1000;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          this.dispatch(block);
        }
      }
      throw new Error('closed');
    } catch (e) {
      if (ctrl.signal.aborted && this.ctrl !== ctrl) return; // replaced by a newer connection
      if (this.stopped) return;
      this.onState?.(e?.status === 401 ? 'unauthorized' : 'offline');
      if (e?.status === 401) return;
      this.timer = setTimeout(() => this.connect(), this.delay);
      this.delay = Math.min(this.delay * 2, 15000);
    }
  }

  dispatch(block) {
    let event = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (!data) return;
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (event === 'reset') {
      this.epoch = msg.epoch;
      this.seq = msg.seq;
      this.onReset?.(msg);
    } else if (event === 'ws') {
      if (msg.seq <= this.seq) return;
      this.seq = msg.seq;
      this.onEvent?.(msg);
    }
  }
}
