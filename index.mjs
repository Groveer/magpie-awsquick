/**
 * magpie-awsquick — your Amazon Quick (AWS Quick desktop) account as a magpie /
 * OpenCode provider.
 *
 * Two halves, one plugin:
 *
 *   sign-in (lib/auth/, from magpie-aws-quick)
 *     Browser OAuth replaying the desktop app's own OIDC+PKCE flow — magpie
 *     opens quick.aws.com/sn, or the "copy sign-in link" flavour only shows the
 *     URL plus a box for the browser's final address — plus the Windows
 *     Credential Manager copy of the installed app's session. Sessions live in
 *     a private per-account store, refresh their own tokens, and keep a stable
 *     per-account device id.
 *
 *   chat (lib/chat/, from magpie-AWS-Quick-bridge)
 *     The caller's system prompt is handed to Amazon Quick whole, in
 *     custom_prompt, with only the agent's own self-introduction neutralised;
 *     function calling rides on a text convention (<client_tool_call>);
 *     conversations continue their Quick thread; every frame is kept under
 *     Amazon Quick's 64 KB limit by dropping tool detail, then shortening the
 *     system prompt, then moving history into an attachment.
 *
 * Models are Quick's agent modes, not raw model ids:
 *   fast / balanced / smart / advanced  (X-Magpie-Effort → thinking_effort)
 *
 * Options (magpie plugin options aws_quick '{…}'), all optional:
 *   sessionDir       where signed-in accounts are stored (default: platform config dir)
 *   oauthPort        fixed localhost callback port for the browser sign-in (default: free port)
 *   oauthTimeoutMs   how long to wait for the browser sign-in (default: 600000)
 *   buildStage       sign-in stage: prod | beta | integ (default prod)
 *   stableDeviceId   send a stable per-account device id as outpostId, like the
 *                    desktop app (default true; false sends none)
 *   stateful         continue Amazon Quick threads across turns (default true;
 *                    false sends the whole conversation every turn)
 *   tool_spec_every  give a continued thread the whole tool description again
 *                    every this many turns (default 6; 0 never)
 *   max_frame_bytes  what one message may weigh (default 63000; 0 sends any size)
 *   default_model    smart | fast | balanced | auto (default smart)
 *   thinking_effort  off | low | medium | high (blank: what the request asks)
 *   request_timeout  give a turn up after this long (default 5m)
 *   read_idle        give a turn up when Amazon Quick writes nothing this long (default 2m)
 *   header_wait      answer a streamed request after this long even before output (default 10s; off waits)
 *   keepalive_interval  ping while a reply is awaited (default 25s, max 60s)
 *   attachments      send oversized history and images as attachments (default true)
 *   show_quick_tools surface Quick's own tools as [Quick: name] lines (default true)
 *   proxy            proxy for the chat WebSocket (default: the environment's)
 *   log              function(line) for plugin diagnostics
 */
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  MODES, chatCompletions, errorResponse, mapModel,
} from './lib/chat/chat.mjs'
import * as threads from './lib/chat/threads.mjs'
import * as qbs from './lib/chat/qbs.mjs'
import { accountModels, models, settings } from './lib/chat/settings.mjs'
import {
  accountIdentity, createSessionStore, defaultStoreDir, isDeviceId,
  keyForSession, OAuthError, startOAuthLogin, takeDiscovery,
} from './lib/auth/oauth.mjs'
import { loadCredManSession } from './lib/auth/credman.mjs'
import { quickUsage } from './lib/auth/usage.mjs'
import { AccountError, accountFor, backendFor, CREDMAN, OAUTH } from './lib/session.mjs'

const ID = 'aws-quick'
// Requests never leave for this address: magpie's fetch is intercepted.
const BASE = 'https://aws-quick.invalid/v1'
// magpie's id for the conversation a request belongs to (chat.headers)
const CONVERSATION = 'x-aws-quick-conversation'

function requestUrl(input) {
  try {
    return new URL(input instanceof Request ? input.url : String(input))
  } catch {
    return null
  }
}

function headerOf(input, init, name) {
  try {
    const own = init?.headers ? new Headers(init.headers).get(name) : null
    return own ?? (input instanceof Request ? input.headers.get(name) : null) ?? ''
  } catch {
    return ''
  }
}

async function readJson(input, init) {
  let raw = init?.body
  if (raw == null && input instanceof Request) raw = await input.text()
  if (raw && typeof raw.getReader === 'function') raw = await new Response(raw).text()
  if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) raw = new TextDecoder().decode(raw)
  if (typeof raw !== 'string') raw = raw == null ? '' : String(raw)
  return JSON.parse(raw || '{}')
}

const wireAbort = (s, cancel) => {
  const onAbort = () => cancel()
  if (s) {
    if (s.aborted) onAbort()
    else s.addEventListener('abort', onAbort, { once: true })
  }
  return () => s?.removeEventListener('abort', onAbort)
}

export const AwsQuickAuthPlugin = async (_input, options) => {
  const opts = options && typeof options === 'object' ? options : {}
  const sessionDir = opts.sessionDir || opts.session_dir || undefined
  const stableDeviceId = opts.stableDeviceId !== false && opts.stable_device_id !== false
  // one answer for the flag: the chat pipeline reads it off cfg, the account
  // layer off storeOpts
  const cfg = { ...settings(opts), stableDeviceId }
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const storeOpts = { sessionDir, fetchImpl: opts.fetchImpl, log, stableDeviceId }
  const sessions = createSessionStore({ dir: sessionDir })
  const storeDir = sessionDir || defaultStoreDir()

  /** One account, ready for a request (the store refreshes an ageing token). */
  const accountOf = async (b) => accountFor(b.backend, { key: b.key, stableDeviceId, log })

  function saveOAuthSession(sess) {
    const key = keyForSession(sess)
    // Re-login to the same account keeps its device id; a new one gets one.
    const prev = sessions.get(key)?.device_id
    sessions.set(key, { ...sess, device_id: isDeviceId(prev) ? prev : sess.device_id || randomUUID() })
    const id = accountIdentity(sess, key)
    return { type: 'success', key, ...(id.accountId ? { accountId: id.accountId } : {}), metadata: { mode: OAUTH, ...id.metadata } }
  }

  const startOAuthOpts = (signal, extra = {}) => ({
    stage: opts.buildStage || opts.build_stage || 'prod',
    port: Number(opts.oauthPort ?? opts.oauth_port) || undefined,
    timeoutMs: Number(opts.oauthTimeoutMs ?? opts.oauth_timeout_ms) || undefined,
    signal,
    fetchImpl: opts.fetchImpl,
    log,
    ...extra,
  })

  // Browser sign-in as a magpie "oauth" method: authorize starts the localhost
  // callback server and hands magpie the sign-in URL — magpie opens the
  // browser itself unless the method sets `opened` — then callback waits on
  // that server for the browser flow.
  function oauthSignIn({ label, labels, instructions, opened }) {
    return {
      type: 'oauth',
      label,
      labels,
      authorize: async (_inputs, { signal } = {}) => {
        let started
        try {
          started = await startOAuthLogin(startOAuthOpts(signal))
        } catch (e) {
          return { type: 'failed', error: `Amazon Quick 账号登录失败：${String(e?.message ?? e).slice(0, 300)}` }
        }
        const { url, done, cancel } = started
        return {
          url,
          method: 'auto',
          instructions,
          ...(opened ? { opened: true } : {}),
          callback: async (_code, { signal: s } = {}) => {
            const unwire = wireAbort(s, cancel)
            try {
              return saveOAuthSession(await done)
            } catch (e) {
              if (e instanceof OAuthError && e.kind === 'abort') return { type: 'failed', error: '登录已取消' }
              return { type: 'failed', error: `Amazon Quick 账号登录失败：${String(e?.message ?? e).slice(0, 300)}` }
            } finally {
              unwire()
            }
          },
        }
      },
    }
  }

  // The "copy sign-in link" variant: magpie shows a paste field (method 'code')
  // instead of opening anything — the user pastes the browser's address-bar URL
  // after signing in. A browser on another computer cannot reach the 127.0.0.1
  // callback: the first paste saves the discovery fields and asks for a second
  // attempt, whose paste finishes the sign-in.
  function oauthPasteSignIn() {
    return {
      type: 'oauth',
      label: '复制登录地址（不自动打开浏览器）',
      labels: { zh: '复制登录地址（不自动打开浏览器）', 'zh-TW': '複製登錄地址（不自動打開瀏覽器）', en: "Copy sign-in link (don't open a browser)" },
      authorize: async (_inputs, { signal } = {}) => {
        const discovery = takeDiscovery(storeDir)
        let started
        try {
          started = await startOAuthLogin(startOAuthOpts(signal, { discovery, dir: storeDir }))
        } catch (e) {
          return { type: 'failed', error: `Amazon Quick 账号登录失败：${String(e?.message ?? e).slice(0, 300)}` }
        }
        const { url, submit, cancel } = started
        return {
          url,
          method: 'code',
          opened: true,
          instructions: discovery
            ? '已记住上次的账号信息。复制下方链接到浏览器里登录，完成后把地址栏里的完整地址粘贴到下面。'
            : '复制下方链接，到你要用的浏览器里打开并登录。登录完把浏览器地址栏里的完整地址粘贴到下面（页面打不开也没关系，复制地址就行）。',
          callback: async (code, { signal: s } = {}) => {
            const unwire = wireAbort(s, cancel)
            try {
              return saveOAuthSession(await submit(code))
            } catch (e) {
              const msg = String(e?.message ?? e)
              if (e instanceof OAuthError && e.kind === 'discovery-saved') {
                return { type: 'failed', error: '账号信息已记下。请再点一次「复制登录地址」，登录后把地址栏的地址粘贴回来（15 分钟内有效）。' }
              }
              if (e instanceof OAuthError && e.kind === 'paste') return { type: 'failed', error: msg }
              if (e instanceof OAuthError && e.kind === 'abort') return { type: 'failed', error: '登录已取消' }
              return { type: 'failed', error: `Amazon Quick 账号登录失败：${msg.slice(0, 300)}` }
            } finally {
              unwire()
              // the paste flow is done one way or another: close the listener
              cancel()
            }
          },
        }
      },
    }
  }

  const plugin = {
    "chat.headers": async (hook, output) => {
      if ((hook?.model?.providerID ?? hook?.provider?.info?.id) === ID && hook?.sessionID) {
        output.headers[CONVERSATION] = String(hook.sessionID).slice(0, 128)
      }
    },

    config: async (config) => {
      config.provider ??= {}
      const was = config.provider[ID] ?? {}
      config.provider[ID] = {
        name: 'Amazon Quick',
        npm: '@ai-sdk/openai-compatible',
        api: BASE,
        ...was,
        models: { ...models(), ...(was.models ?? {}) },
      }
    },

    auth: {
      provider: ID,
      // Quick multiplexes turns on one connection by thread_id, so per-account
      // serialisation here would only starve single-account users.
      maxConcurrency: 8,
      methods: [
        oauthSignIn({
          label: '账号登录（浏览器 OAuth，无需桌面端）',
          labels: { zh: '账号登录（浏览器 OAuth，无需桌面端）', 'zh-TW': '帳號登錄（瀏覽器 OAuth，無需桌面端）', en: 'Browser sign-in (OAuth, no desktop app)' },
          instructions: '在打开的页面完成 Amazon 登录；如果打开的不是你要用的浏览器，复制下面的链接到那个浏览器里打开。登录需在本机完成。',
        }),
        oauthPasteSignIn(),
        {
          // No prompts and no key field: magpie calls authorize directly.
          // Windows only: the installed app's session is read straight from
          // Credential Manager (OIDC refresh covers expiry, and the refreshed
          // tokens are written back so the app keeps working).
          type: 'api',
          keyless: true,
          label: '本地凭据（Amazon Quick 桌面端登录态）',
          labels: { zh: '本地凭据（Amazon Quick 桌面端登录态）', 'zh-TW': '本機憑據（Amazon Quick 桌面端登錄態）' },
          authorize: async () => {
            if (process.platform !== 'win32') {
              return { type: 'failed', error: '本地凭据只在 Windows 可用（读取 Amazon Quick 桌面端的凭据管理器）。请改用浏览器登录。' }
            }
            try {
              const sess = await loadCredManSession()
              if (!sess?.jwt) {
                return { type: 'failed', error: '没有找到 Amazon Quick 桌面端的登录态：请先打开 Amazon Quick 登录，再重试' }
              }
              // Exercise the real path once: a fresh token returns as-is, an
              // expired one triggers the OIDC refresh + write-back.
              const b = backendFor({ type: 'api', key: 'aws-quick-local', metadata: { mode: CREDMAN } }, storeOpts)
              await accountOf(b)
              // No per-account key here, so only an email may identify the account.
              const id = accountIdentity(sess)
              return { type: 'success', key: 'aws-quick-local', ...(id.accountId ? { accountId: id.accountId } : {}), metadata: { mode: CREDMAN, ...id.metadata } }
            } catch (e) {
              return { type: 'failed', error: `无法读取 Amazon Quick 桌面端登录态：${String(e?.message ?? e).slice(0, 300)}` }
            }
          },
        },
      ],

      /**
       * magpie's per-request hook: answers /v1/models and /v1/chat/completions
       * for the account `getAuth()` names.
       */
      async loader(getAuth) {
        return {
          baseURL: BASE,
          apiKey: 'aws-quick',
          async fetch(request, init) {
            const url = requestUrl(request)
            const method = String(init?.method ?? (request instanceof Request ? request.method : 'GET')).toUpperCase()
            const pathname = (url?.pathname ?? '').replace(/\/+$/, '')
            if (pathname.endsWith('/models') && method === 'GET') {
              const created = Math.floor(Date.now() / 1000)
              return Response.json({
                object: 'list',
                data: MODES.map((id) => ({ id, object: 'model', created, owned_by: 'amazon-quick' })),
              })
            }
            if (!pathname.endsWith('/chat/completions') || method !== 'POST') {
              return errorResponse(404, 'not_found', `Amazon Quick serves chat completions only, not ${method} ${url?.pathname ?? pathname}`)
            }
            let body
            try {
              body = await readJson(request, init)
            } catch {
              return errorResponse(400, 'invalid_request_error', 'the request body is not JSON')
            }

            const auth = await getAuth()
            const b = backendFor(auth, storeOpts)
            if (!b) return errorResponse(401, 'upstream_session_unavailable', 'Amazon Quick is not signed in')
            let account
            try {
              account = await accountOf(b)
            } catch (e) {
              // Only a dead sign-in is a 401: a network blip while renewing the
              // token must not read as "sign in again".
              const status = Number(e?.status)
              const dead = e instanceof AccountError || e?.signIn === 'expired' || e?.kind === 'auth'
                || (status >= 400 && status < 500)
              if (!dead) return errorResponse(502, 'upstream_error', String(e?.message ?? e))
              return errorResponse(401, 'upstream_session_unavailable', String(e?.message ?? e), { 'x-magpie-sign-in': 'expired' })
            }

            const headers = new Headers(init?.headers ?? (request instanceof Request ? request.headers : undefined))
            return chatCompletions({
              body,
              auth: account,
              cfg,
              signal: init?.signal ?? (request instanceof Request ? request.signal : undefined),
              conversation: threads.conversationOf(headers),
              effort: headers.get('x-magpie-effort') ?? headerOf(request, init, 'x-magpie-effort') ?? '',
            })
          },
        }
      },

      // magpie's own hook (OpenCode ignores it): agent-hour quota for the
      // account card and Usage page.
      async usage(getAuth, _provider, ctx) {
        const b = backendFor(await getAuth(), storeOpts)
        if (!b) return { error: '未登录 Amazon Quick 账号', windows: [], signIn: 'kept' }
        try {
          const res = await quickUsage(async () => {
            await b.backend.ensure()
            return b.backend.session()
          }, { fetchImpl: opts.fetchImpl, signal: ctx?.signal })
          // `res` already carries signIn ('kept', or 'expired' when the quota
          // call found the sign-in dead): do not overwrite it.
          return res
        } catch (e) {
          const status = Number(e?.status)
          const dead = e instanceof AccountError || e?.signIn === 'expired' || e?.kind === 'auth'
            || (status >= 400 && status < 500)
          return { error: String(e?.message ?? e), windows: [], signIn: dead ? 'expired' : 'kept' }
        }
      },
    },

    provider: {
      id: ID,
      // The account's own list: its settings name the modes it may not use and
      // say whether it has the advanced one. A failure leaves the list as it was.
      async models(provider, { auth } = {}) {
        const listed = provider?.models ?? {}
        const b = backendFor(auth, storeOpts)
        if (!b) return listed
        try {
          return accountModels(listed, await qbs.settings(await accountOf(b)))
        } catch {
          return listed
        }
      },
    },
  }

  return plugin
}

export default { id: ID, server: AwsQuickAuthPlugin }

// Test surface (the host calls every exported function).
export const _internal = {
  ID, BASE, MODES, mapModel, models, accountModels, settings, threads, qbs,
  chatCompletions, errorResponse, accountFor, backendFor, AccountError, CREDMAN, OAUTH,
}
