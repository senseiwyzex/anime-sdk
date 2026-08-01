import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as nodeCrypto from 'node:crypto';
import { Readable } from 'node:stream';
import { BaseProvider } from '../providers/BaseProvider.js';
import { BaseMetadataProvider, BrowseKind } from '../meta/BaseMetadataProvider.js';
import {
  ContentLanguage,
  IUnitTracks,
  MediaCatalogType,
  MediaFormat,
  MediaSeason,
  ResolvedMediaStream,
  SdkCache,
} from '../types/index.js';
import { proxifySubtitleUrl } from '../utils/subtitles.js';
import { strictUnwrapUrn } from '../utils/urn.js';
import {
  downloadVideo,
  downloadMangaPage,
  downloadMangaChapter,
  detectImageExtension,
} from '../download/index.js';

export interface ServerOptions {
  providers: BaseProvider[];
  /**
   * Metadata providers exposed under `/meta/*`. AniList, MAL (Jikan), and
   * Kitsu providers all implement {@link BaseMetadataProvider} — pass any
   * combination, and `/meta/*` callers select with `?provider=<id>`.
   */
  metaProviders?: BaseMetadataProvider[];
  port?: number;
  auth?: { token: string };
  /**
   * Enable the `/proxy` endpoint and automatically rewrite stream `sourceUrl` values
   * to go through it — so browsers can play streams that require custom headers.
   */
  proxy?: boolean;
  /**
   * Explicit `proxyBase` URL. When omitted (default), the server derives
   * the base from each incoming request's `Host` header — so the SDK
   * works behind reverse proxies / on cloud hosts without configuration.
   * Set this when the public URL differs from what `Host` reports
   * (e.g. `https://api.example.com` proxied to an internal `:3000`).
   */
  proxyBase?: string;
  /**
   * When set, `/proxy` requires every `url` query param to be accompanied
   * by an HMAC-SHA256 signature in `sig` (computed over `url` and `h`,
   * keyed by this secret, hex-encoded). The proxy rewriter in this server
   * automatically signs URLs it emits, so most callers don't need to do
   * anything beyond setting this option. Unsigned/invalid-signature
   * requests are rejected with 401.
   */
  proxySignSecret?: string;
  /**
   * Optional allowlist of upstream hostnames the `/proxy` endpoint is
   * permitted to fetch. Each entry is matched as a *suffix* of the target
   * URL's hostname, so `"wixstatic.com"` covers `static.wixstatic.com`
   * and friends. When set, targets outside the list are rejected with 403
   * — defends against SSRF (the proxy otherwise turns the server into an
   * open HTTP relay). When omitted, all hosts are allowed.
   */
  proxyAllowedHosts?: string[];
  /**
   * Optional read/write cache for provider responses. When set, `/search`,
   * `/content`, `/stream`, `/tracks`, and `/meta/*` results are looked up
   * by a stable key before invoking the provider. See {@link SdkCache} for
   * the contract and the key namespacing used.
   */
  cache?: SdkCache;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Expose-Headers': '*',
};

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...CORS,
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function err(res: http.ServerResponse, status: number, message: string): void {
  json(res, status, { error: message });
}

function timingSafeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return nodeCrypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch {
    return false;
  }
}

function computeProxySignature(
  targetUrl: string,
  hParam: string | undefined,
  secret: string,
): string {
  const h = nodeCrypto.createHmac('sha256', secret);
  h.update(targetUrl);
  if (hParam) h.update('|h=' + hParam);
  return h.digest('hex');
}

function buildProxyUrl(
  proxyBase: string,
  targetUrl: string,
  hParam: string | undefined,
  secret: string | undefined,
): string {
  const parts = [`url=${encodeURIComponent(targetUrl)}`];
  if (hParam) parts.push(`h=${encodeURIComponent(hParam)}`);
  if (secret) parts.push(`sig=${computeProxySignature(targetUrl, hParam, secret)}`);
  return `${proxyBase}?${parts.join('&')}`;
}

/**
 * Rewrite every URI in an HLS manifest so each segment/key/sub-playlist
 * is fetched through the proxy endpoint, preserving the original headers param.
 */
function rewriteHls(manifest: string, baseUrl: string, proxyBase: string, hParam?: string): string {
  const h = hParam ? `&h=${encodeURIComponent(hParam)}` : '';
  const wrap = (uri: string) => {
    try {
      const abs = new URL(uri, baseUrl).href;
      return `${proxyBase}?url=${encodeURIComponent(abs)}${h}`;
    } catch {
      return uri;
    }
  };
  return manifest
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#'))
        return t.replace(/URI=(["'])(.*?)\1/g, (_, q, u) => `URI=${q}${wrap(u)}${q}`);
      return wrap(t);
    })
    .join('\n');
}

/**
 * Rewrite video stream `sourceUrl` fields (and subtitle URLs) to route through
 * the proxy, with any required headers encoded in the `h` query param.
 */
function proxyifyStream(
  stream: ResolvedMediaStream,
  proxyBase: string,
  signSecret: string | undefined,
): ResolvedMediaStream {
  if (stream.type === 'manga') {
    const hParam =
      stream.pages.headers && Object.keys(stream.pages.headers).length > 0
        ? Buffer.from(JSON.stringify(stream.pages.headers)).toString('base64')
        : undefined;
    return {
      type: 'manga',
      pages: {
        ...stream.pages,
        imageUrls: stream.pages.imageUrls.map((url) =>
          buildProxyUrl(proxyBase, url, hParam, signSecret),
        ),
      },
    };
  }

  if (stream.type !== 'video') return stream;
  return {
    type: 'video',
    streams: stream.streams.map((s) => {
      const hParam =
        s.headers && Object.keys(s.headers).length > 0
          ? Buffer.from(JSON.stringify(s.headers)).toString('base64')
          : undefined;
      const subtitles = s.subtitles?.map((t) => ({
        ...t,
        url: proxifySubtitleUrl(proxyBase, t, { headers: s.headers, signSecret }),
      }));
      return {
        ...s,
        sourceUrl: buildProxyUrl(proxyBase, s.sourceUrl, hParam, signSecret),
        ...(subtitles ? { subtitles } : {}),
      };
    }),
  };
}

/** Wrap the subtitle URLs returned by `fetchUnitTracks` through `/proxy`. */
function proxyifyTracks(
  tracks: IUnitTracks,
  proxyBase: string,
  signSecret: string | undefined,
): IUnitTracks {
  return {
    ...tracks,
    subtitles: tracks.subtitles.map((t) => ({
      ...t,
      url: proxifySubtitleUrl(proxyBase, t, { headers: tracks.headers, signSecret }),
    })),
  };
}

/**
 * Creates an HTTP request handler compatible with Node.js http.createServer
 * and Vercel Serverless Functions.
 */
export function createRequestHandler(options: ServerOptions) {
  const {
    providers,
    metaProviders = [],
    port = 3000,
    auth,
    proxy = false,
    cache,
    proxyBase: configuredProxyBase,
    proxySignSecret,
    proxyAllowedHosts,
  } = options;

  const pendingDownloads = new Map<
    string,
    {
      filePath: string;
      tmpDir: string;
      filename: string;
    }
  >();

  function storePending(filePath: string, tmpDir: string, filename: string): string {
    const token = nodeCrypto.randomUUID();
    pendingDownloads.set(token, { filePath, tmpDir, filename });
    setTimeout(
      () => {
        const info = pendingDownloads.get(token);
        if (info) {
          try {
            fs.unlinkSync(info.filePath);
          } catch {}
          try {
            fs.rmdirSync(info.tmpDir);
          } catch {}
          pendingDownloads.delete(token);
        }
      },
      10 * 60 * 1000,
    );
    return token;
  }

  function servePending(
    res: http.ServerResponse,
    token: string | null,
    contentType: string,
  ): boolean {
    if (!token) {
      err(res, 400, 'Missing param: token');
      return true;
    }
    const info = pendingDownloads.get(token);
    if (!info) {
      err(res, 404, 'Download expired or not found');
      return true;
    }
    pendingDownloads.delete(token);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(info.filePath);
    } catch {
      err(res, 500, 'File missing after download');
      return true;
    }
    res.writeHead(200, {
      ...CORS,
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename="${info.filename}"`,
    });
    const rs = fs.createReadStream(info.filePath);
    const cleanup = () => {
      try {
        fs.unlinkSync(info.filePath);
      } catch {}
      try {
        fs.rmdirSync(info.tmpDir);
      } catch {}
    };
    rs.on('end', cleanup);
    rs.on('error', cleanup);
    rs.pipe(res);
    return true;
  }

  async function cached<T>(key: string, compute: () => Promise<T>): Promise<T> {
    if (!cache) return compute();
    const hit = await cache.get(key);
    if (hit !== undefined) return hit as T;
    const value = await compute();
    await cache.set(key, value);
    return value;
  }

  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', `http://localhost`);
    const q = url.searchParams;
    const hostHeader = req.headers.host ?? `localhost:${port}`;
    const scheme =
      (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() ?? 'http';
    const proxyBase = configuredProxyBase ?? `${scheme}://${hostHeader}/proxy`;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return;
    }

    if (auth) {
      const header = req.headers['authorization'] ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      if (token !== auth.token) return err(res, 401, 'Unauthorized');
    }

    if (req.method !== 'GET') return err(res, 405, 'Method not allowed');

    if (url.pathname === '/health') {
      return json(res, 200, {
        ok: true,
        providers: providers.map((p) => p.id),
        metaProviders: metaProviders.map((p) => p.id),
        proxy,
      });
    }

    const findProvider = (id: string | null): BaseProvider | null =>
      id ? (providers.find((p) => p.id === id) ?? null) : null;

    const findMetaProvider = (id: string | null): BaseMetadataProvider | null =>
      id ? (metaProviders.find((p) => p.id === id) ?? null) : null;

    try {
      // ── Proxy ──────────────────────────────────────────────────────────
      if (url.pathname === '/proxy') {
        if (!proxy)
          return err(res, 404, 'Proxy not enabled — set proxy: true in options');

        const targetUrl = q.get('url');
        if (!targetUrl) return err(res, 400, 'Missing param: url');

        if (proxyAllowedHosts && proxyAllowedHosts.length > 0) {
          let targetHost: string;
          try {
            targetHost = new URL(targetUrl).hostname;
          } catch {
            return err(res, 400, 'Invalid url');
          }
          const ok = proxyAllowedHosts.some(
            (h) => targetHost === h || targetHost.endsWith(`.${h}`),
          );
          if (!ok) return err(res, 403, `Target host ${targetHost} not in allowlist`);
        }

        const hParam = q.get('h');
        if (proxySignSecret) {
          const sig = q.get('sig');
          if (!sig) return err(res, 401, 'Missing required `sig` query parameter');
          const expected = computeProxySignature(targetUrl, hParam ?? undefined, proxySignSecret);
          if (!timingSafeEquals(sig, expected)) {
            return err(res, 401, 'Invalid proxy signature');
          }
        }
        const upstreamHeaders: Record<string, string> = {
          Accept: '*/*',
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Encoding': 'identity',
        };
        if (hParam) {
          try {
            Object.assign(
              upstreamHeaders,
              JSON.parse(Buffer.from(hParam, 'base64').toString('utf8')),
            );
          } catch {}
        }
        if (req.headers.range) upstreamHeaders['Range'] = req.headers.range;

        const abortCtrl = new AbortController();
        req.on('close', () => abortCtrl.abort());

        let upstream: Response;
        try {
          upstream = await fetch(targetUrl, {
            headers: upstreamHeaders,
            redirect: 'follow',
            signal: abortCtrl.signal,
          });
        } catch (fetchErr) {
          const msg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
          console.error(`Proxy fetch failed for ${targetUrl}: ${msg}`);
          return err(res, 502, `Upstream fetch failed: ${msg}`);
        }

        if (!upstream.ok) {
          const text = await upstream.text().catch(() => 'No body');
          console.error(
            `Proxy upstream error ${upstream.status} for ${targetUrl}: ${text.slice(0, 200)}`,
          );
          return err(
            res,
            upstream.status === 404 ? 404 : 502,
            `Upstream returned ${upstream.status}: ${text.slice(0, 100)}`,
          );
        }

        const ct = upstream.headers.get('content-type') ?? '';
        const looksLikeHls =
          ct.toLowerCase().includes('mpegurl') || targetUrl.split('?')[0].endsWith('.m3u8');

        if (looksLikeHls) {
          const text = await upstream.text();
          if (text.trim().startsWith('#EXTM3U') || looksLikeHls) {
            const rewritten = rewriteHls(text, targetUrl, proxyBase, hParam ?? undefined);
            const buf = Buffer.from(rewritten, 'utf8');
            res.writeHead(upstream.status, {
              ...CORS,
              'Content-Type': 'application/vnd.apple.mpegurl',
              'Content-Length': buf.length,
            });
            res.end(buf);
            return;
          }
        }

        const ctOverride = q.get('ct');
        let contentType = ct || 'application/octet-stream';
        if (ctOverride) {
          contentType = ctOverride;
        } else if (
          targetUrl.split('?')[0].toLowerCase().endsWith('.ts') &&
          (ct.startsWith('image/') || (ct.startsWith('text/') && !ct.includes('html')))
        ) {
          contentType = 'video/mp2t';
        }
        if (
          contentType === 'application/octet-stream' &&
          targetUrl.split('?')[0].toLowerCase().endsWith('.mp4')
        ) {
          contentType = 'video/mp4';
        }

        const outHeaders: Record<string, string> = { ...CORS, 'Content-Type': contentType };
        const cl = upstream.headers.get('content-length');
        if (cl) outHeaders['Content-Length'] = cl;
        const cr = upstream.headers.get('content-range');
        if (cr) outHeaders['Content-Range'] = cr;
        const ar = upstream.headers.get('accept-ranges');
        outHeaders['Accept-Ranges'] = ar ?? 'bytes';

        res.writeHead(upstream.status, outHeaders);

        if (upstream.body) {
          const readable = Readable.fromWeb(
            upstream.body as Parameters<typeof Readable.fromWeb>[0],
          );
          readable.on('error', () => {});
          res.on('close', () => readable.destroy());
          readable.pipe(res);
        } else {
          res.end();
        }
        return;
      }

      // ── API Endpoints ──────────────────────────────────────────────────
      if (url.pathname === '/search') {
        const query = q.get('q');
        const provider = findProvider(q.get('provider'));
        if (!query) return err(res, 400, 'Missing param: q');
        if (!provider) return err(res, 400, 'Missing or unknown param: provider');
        const items = await cached(`search:${provider.id}:${query}`, () => provider.search(query));
        return json(res, 200, items);
      }

      if (url.pathname === '/content') {
        const mediaId = q.get('mediaId');
        const provider = findProvider(q.get('provider'));
        if (!mediaId) return err(res, 400, 'Missing param: mediaId');
        if (!provider) return err(res, 400, 'Missing or unknown param: provider');
        const units = await cached(`content:${provider.id}:${mediaId}`, () =>
          provider.fetchContentUnits(mediaId),
        );
        return json(res, 200, units);
      }

      if (url.pathname === '/stream') {
        const unitId = q.get('unitId');
        const provider = findProvider(q.get('provider'));
        const language = q.get('language') as ContentLanguage | null;
        if (!unitId) return err(res, 400, 'Missing param: unitId');
        if (!provider) return err(res, 400, 'Missing or unknown param: provider');
        let stream = await cached(`stream:${provider.id}:${unitId}:${language ?? ''}`, () =>
          provider.resolveStream(unitId, language ?? undefined),
        );
        if (proxy) stream = proxyifyStream(stream, proxyBase, proxySignSecret);
        return json(res, 200, stream);
      }

      if (url.pathname === '/tracks') {
        const unitId = q.get('unitId');
        const provider = findProvider(q.get('provider'));
        const language = q.get('language') as ContentLanguage | null;
        if (!unitId) return err(res, 400, 'Missing param: unitId');
        if (!provider) return err(res, 400, 'Missing or unknown param: provider');
        if (!provider.fetchUnitTracks) {
          return err(res, 501, 'Provider does not support direct tracks endpoint');
        }
        const tracks = await cached(`tracks:${provider.id}:${unitId}:${language ?? ''}`, () =>
          provider.fetchUnitTracks!(unitId, language ?? undefined),
        );
        const proxied = proxy ? proxyifyTracks(tracks, proxyBase, proxySignSecret) : tracks;
        return json(res, 200, proxied);
      }

      return err(res, 404, 'Endpoint not found');
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return err(res, 500, message);
    }
  };
}

export function startServer(options: ServerOptions): http.Server {
  const handler = createRequestHandler(options);
  const server = http.createServer(handler);
  server.listen(options.port ?? 3000);
  return server;
}
