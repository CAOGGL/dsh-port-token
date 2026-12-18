/**
 * Host half of `dsh-port-token`.
 *
 * `dsh web` prints one URL carrying the per-process launch token, which the
 * Web shell exchanges for an HttpOnly cookie and never exposes to the page
 * again. This row re-reads those facts from the live services — `webServer`
 * owns the bound port, the token authentication plugin owns the launch token —
 * and serves them to the authenticated page on one exact route, so the browser
 * badge can display them without a second copy of the token living anywhere
 * else.
 *
 * On 0.2.3-alpha.1 and later (including 0.3.x) the web server applies its
 * default `required` auth policy to every route before calling the handler,
 * passing the admitted Peer as the third argument, and the launch token is
 * contributed through the `webserver/entry-url` event because `connection` no
 * longer owns `authenticatedUrl()`. Older hosts have neither; they run the
 * handler directly with `(req, res)` and the handler admits the request itself
 * through `connection.admit(req)`.
 *
 * Either way the route admits only requests that pass the same fence and
 * session check as `/api`, so a reader of this JSON can already drive the
 * Harness.
 *
 * @module dsh-port-token
 */

/** Stable Cordis plugin name. */
export const name = 'port-token'

/** Both services must be live before the route can answer with real facts. */
export const inject = ['webServer', 'connection']

/** Exact path the browser badge reads. */
export const INFO_PATH = '/dsh-port-token/info'

/** Loopback host the canonical local URL always names. */
const LOOPBACK_HOST = '127.0.0.1'

/**
 * Ask whichever plugin owns this process's launch token for the URL that
 * carries it. The token authentication plugin pushes one entry per
 * `webserver/entry-url` listener, so the one matching our base origin and path
 * with exactly one non-empty `token` is this instance's authenticated URL.
 * @param ctx - plugin context carrying `webServer` and `emit`.
 * @param baseUrl - clean origin URL to decorate with the token.
 * @returns the token-bearing URL, or undefined when nothing contributed one.
 */
function contributedUrl(ctx, baseUrl) {
  const entries = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', baseUrl, entries)
  const root = new URL(baseUrl)
  const match = entries.find((candidate) => {
    let url
    try {
      url = new URL(candidate.url)
    } catch {
      return false
    }
    return url.origin === root.origin
      && url.pathname === root.pathname
      && url.searchParams.getAll('token').length === 1
      && Boolean(url.searchParams.get('token'))
  })
  return match === undefined ? undefined : match.url
}

/**
 * Read the port, token, and token-bearing URL of this process.
 *
 * Hosts before 0.2.3-alpha.1 expose `connection.authenticatedUrl()` and keep
 * using it; from 0.2.3-alpha.1 on the URL comes from the
 * `webserver/entry-url` contribution instead.
 * @param connection - Host connection service (pre-0.2.3 hosts own the launch token here).
 * @param port - the port the Web server actually bound.
 * @param ctx - plugin context, needed for the event-based lookup on 0.2.3-alpha.1+.
 * @returns the instance facts served to the page.
 */
export function describeInstance(connection, port, ctx) {
  const origin = `http://${LOOPBACK_HOST}:${String(port)}`
  let url
  if (typeof connection?.authenticatedUrl === 'function') {
    url = connection.authenticatedUrl(origin)
  } else {
    if (ctx === undefined) {
      throw new Error('dsh-port-token: connection.authenticatedUrl() is unavailable and no plugin context was supplied for webserver/entry-url')
    }
    url = contributedUrl(ctx, origin)
    if (url === undefined) {
      throw new Error('dsh-port-token: no authentication plugin contributed a token-bearing URL via webserver/entry-url')
    }
  }
  const token = new URL(url).searchParams.get('token') ?? ''
  return { port, origin, url, token }
}

/**
 * Write one JSON response with no-store caching.
 * @param res - the owning response.
 * @param status - HTTP status.
 * @param body - JSON-serializable payload.
 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/**
 * Answer one info request for an authenticated page.
 * @param ctx - plugin context carrying both services.
 * @param req - the inbound request.
 * @param res - the response this handler owns.
 * @param peer - the admitted Peer passed by 0.2.3-alpha.1+ web servers; undefined on older hosts.
 */
function handleInfo(ctx, req, res, peer) {
  try {
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' })
      res.end()
      return
    }
    // On 0.2.3-alpha.1+ the web server admits the request before calling this
    // handler. Older servers do not; there the handler must admit it through
    // connection.admit(req) itself.
    if (peer === undefined) {
      const admission = ctx.connection?.admit?.(req)
      if (admission !== undefined && admission.rejection !== undefined) {
        sendJson(res, admission.rejection, {
          ok: false,
          code: admission.rejection === 401 ? 'unauthenticated' : 'untrusted-request',
        })
        return
      }
    }
    sendJson(res, 200, {
      ok: true,
      host: ctx.webServer.host,
      ...describeInstance(ctx.connection, ctx.webServer.port, ctx),
    })
  } catch (error) {
    if (res.headersSent) {
      res.end()
      return
    }
    sendJson(res, 500, {
      ok: false,
      code: 'internal',
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Register the info route for the lifetime of this plugin.
 * @param ctx - plugin context.
 */
export function apply(ctx) {
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: INFO_PATH, handler: (req, res, peer) => handleInfo(ctx, req, res, peer) }),
    'port-token: instance info route',
  )
}
