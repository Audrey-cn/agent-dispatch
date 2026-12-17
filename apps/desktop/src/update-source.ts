import { readFileSync, writeFileSync } from 'node:fs';

export type Source = 'web' | 'api' | 'assets';
type Backoff = Partial<Record<Source, number>>;
export type CheckTrace = {
  codes: string[];
  recovered: boolean;
  source?: Source;
  retryAt?: number;
  limit?: 'quota' | 'retry-after' | 'throttle';
  attempts?: { source: Source; code: string; retryAt?: number; limit?: CheckTrace['limit'] }[];
};

export class UpdateCheckError extends Error {
  constructor(
    readonly kind: 'network' | 'timeout' | 'service' | 'limit' | 'http' | 'metadata' | 'tls',
    readonly code: string,
    readonly retry = false,
    readonly retryAfterMs?: number,
    readonly limit?: CheckTrace['limit'],
  ) {
    super('Update check: ' + code);
  }
}

const day = 86_400_000;
export class ReleaseSession {
  private readonly until: Backoff = {};
  constructor(private readonly file?: string) {
    if (!file) return;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      const now = Date.now();
      for (const key of ['web', 'api', 'assets'] as const) {
        const value = saved[key];
        if (Number.isSafeInteger(value) && value > now && value <= now + day) this.until[key] = value;
      }
    } catch {
      /* Optional scheduling hints only. */
    }
  }

  remaining(source: Source) {
    return Math.max(0, (this.until[source] ?? 0) - Date.now());
  }

  defer(source: Source, ms: number) {
    this.until[source] = Date.now() + Math.min(ms, day);
    if (!this.file) return;
    try {
      writeFileSync(this.file, JSON.stringify(this.until), { mode: 0o600 });
    } catch {
      /* Still observe the server deadline in this process. */
    }
  }
}

const transient = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

export function checkFailure(error: unknown) {
  if (error instanceof UpdateCheckError) return error;
  if (error instanceof SyntaxError) return new UpdateCheckError('metadata', 'INVALID_JSON');
  if (error instanceof Error && error.name === 'TimeoutError')
    return new UpdateCheckError('timeout', 'TIMEOUT', true);
  const cause = (error as { cause?: { code?: unknown } })?.cause?.code;
  if (typeof cause === 'string' && transient.has(cause))
    return new UpdateCheckError(cause.includes('TIME') ? 'timeout' : 'network', cause, true);
  if (typeof cause === 'string' && /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(cause))
    return new UpdateCheckError('tls', 'TLS_VERIFY');
  return new UpdateCheckError('network', 'FETCH_FAILED');
}

const repo = 'Audrey-cn/agent-dispatch';
export const releases = 'https://github.com/' + repo + '/releases/';
const redirectStatus = new Set([301, 302, 303, 307, 308]);
const cdn = new Set([
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

function requireReady(session: ReleaseSession, source: Source) {
  const remaining = session.remaining(source);
  if (remaining) throw new UpdateCheckError('limit', 'COOLDOWN', false, remaining);
}

async function rejectHttp(res: Response, session: ReleaseSession, source: Source): Promise<never> {
  const status = res.status;
  const quota = res.headers.get('x-ratelimit-remaining') === '0';
  const retry = res.headers.get('retry-after');
  // Secondary limits can be returned without rate headers. Only inspect a bounded
  // GitHub JSON message and never persist the message or other response fields.
  let secondary = false;
  if (
    status === 403 &&
    source === 'api' &&
    !quota &&
    retry === null &&
    res.headers.get('content-type')?.includes('application/json')
  ) {
    try {
      const { message } = JSON.parse(await readMetadata(res, 8192));
      secondary =
        typeof message === 'string' && /secondary rate limit|API rate limit exceeded/i.test(message);
    } catch {
      /* A non-standard denial remains an ordinary 403. */
    }
  } else {
    void res.body?.cancel().catch(() => {});
  }
  const limited = status === 429 || (status === 403 && (quota || retry !== null || secondary));
  const temporary = [408, 500, 502, 503, 504].includes(status);
  const kind = limited ? 'limit' : temporary ? 'service' : 'http';
  let retryMs: number | undefined;
  if (limited || retry !== null) {
    const now = Date.now();
    const reset = quota ? Number(res.headers.get('x-ratelimit-reset')) * 1000 - now : 0;
    const wait = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry ?? '') - now;
    const delay = Math.max(Number.isFinite(reset) ? reset : 0, Number.isFinite(wait) ? wait : 0);
    retryMs = Math.min(day, delay > 0 ? delay : 60_000);
    session.defer(source, retryMs);
  } else if (status === 403) {
    // A plain denial is not evidence of quota use. Avoid immediately repeating it on download.
    session.defer(source, 60_000);
  }
  throw new UpdateCheckError(
    kind,
    'HTTP_' + status,
    temporary && !retryMs,
    retryMs,
    limited ? (quota ? 'quota' : retry !== null ? 'retry-after' : 'throttle') : undefined,
  );
}

export async function latestResponse(
  source: 'web' | 'api',
  current: string,
  session: ReleaseSession,
  signal?: AbortSignal,
) {
  requireReady(session, source);
  const api = source === 'api';
  const timeout = AbortSignal.timeout(6500);
  const res = await fetch(
    api ? 'https://api.github.com/repos/' + repo + '/releases/latest' : releases + 'latest',
    {
      headers: {
        'User-Agent': 'Dispatch-Desktop/' + current,
        'Cache-Control': 'no-cache',
        ...(api ? { Accept: 'application/vnd.github+json' } : {}),
      },
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      redirect: 'manual',
    },
  );
  if (api ? res.status === 200 : redirectStatus.has(res.status)) return res;
  if (!api && res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new UpdateCheckError('http', 'WEB_NO_REDIRECT');
  }
  return rejectHttp(res, session, source);
}

// Bound decoded bytes as well as Content-Length. A captive portal must not become a release.
export async function readMetadata(res: Response, max: number) {
  const tooLarge = () => new UpdateCheckError('metadata', 'METADATA_TOO_LARGE');
  if (Number(res.headers.get('content-length')) > max) {
    void res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  if (res.body)
    for await (const chunk of res.body) {
      bytes += chunk.byteLength;
      if (bytes > max) throw tooLarge();
      chunks.push(Buffer.from(chunk));
    }
  return Buffer.concat(chunks).toString('utf8');
}

export async function fetchAsset(
  version: string,
  name: string,
  session: ReleaseSession,
  signal: AbortSignal,
  offset = 0,
) {
  requireReady(session, 'assets');
  let url = releases + 'download/v' + version + '/' + name;
  for (let hop = 0; hop <= 3; hop++) {
    signal.throwIfAborted();
    const res = await fetch(url, {
      redirect: 'manual',
      signal,
      headers: {
        'Accept-Encoding': 'identity',
        'Cache-Control': 'no-cache',
        ...(offset ? { Range: 'bytes=' + offset + '-' } : {}),
      },
    });
    if (redirectStatus.has(res.status)) {
      void res.body?.cancel().catch(() => {});
      const location = res.headers.get('location');
      const next = location && URL.canParse(location) ? new URL(location) : undefined;
      if (
        !next ||
        next.protocol !== 'https:' ||
        next.port ||
        next.username ||
        next.password ||
        !cdn.has(next.hostname)
      )
        break;
      url = next.href;
      continue;
    }
    if (offset && res.status === 416) return res;
    if (!res.ok) return rejectHttp(res, session, 'assets');
    return res;
  }
  throw new UpdateCheckError('metadata', 'INVALID_ASSET_REDIRECT');
}
