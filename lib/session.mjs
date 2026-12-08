// The seam between this plugin's accounts (lib/auth/) and the chat pipeline
// (lib/chat/).
//
// lib/auth/ holds the sign-in taken from magpie-aws-quick: browser OAuth with
// the desktop app's own OIDC+PKCE flow, the Windows Credential Manager copy of
// the app's session, a private per-account session store, token refresh and
// the stable per-account device id. It hands out "sncs-shaped" sessions —
// { id_token, ws_host, tenant_url, actor_arn, usable_until, … }.
//
// lib/chat/ was written for magpie's own OAuth accounts and expects an
// "account": { provider, quickProvider, idToken, access, wsHost, wsPath,
// actorArn, deviceId, tenantUrl, accountId, awsAccountId }. `accountView()`
// is the mapping, `backendFor()` picks the store behind an account.

import {
  createDirectBackend,
  createSessionStore,
  defaultStoreDir,
  oauthDeviceId,
} from "./auth/oauth.mjs"
import { createCredManBackend, credManDeviceId } from "./auth/credman.mjs"

/** Thrown when an account cannot be used at all (as opposed to one bad turn). */
export class AccountError extends Error {
  constructor(message, { status = 401, signIn = "" } = {}) {
    super(message)
    this.name = "AccountError"
    this.status = status
    if (signIn) this.signIn = signIn
  }
}

export const OAUTH = "oauth"
export const CREDMAN = "local-credman"

/** The session store both the plugin and the sign-in methods share. */
export function store(opts = {}) {
  return createSessionStore({ dir: opts.sessionDir })
}

export function storeDir(opts = {}) {
  return opts.sessionDir || defaultStoreDir()
}

/**
 * One chat-pipeline account from a stored session.
 *
 * `key` scopes Quick threads to the account (magpie's account key), `deviceId`
 * is sent as the desktop's outpostId — Amazon Quick reads it as the device the
 * conversation comes from.
 */
export function accountView(sncs, { key = "", deviceId = "" } = {}) {
  const jwt = String(sncs?.id_token || sncs?.jwt || "")
  if (!jwt) throw new AccountError("the stored session has no token; sign in again", { signIn: "expired" })
  const wsHost = String(sncs?.ws_host || "")
  if (!wsHost) throw new AccountError("the stored session has no ws_host; sign in again", { signIn: "expired" })
  const provider = String(sncs?.provider || "social").trim().toLowerCase() || "social"
  const until = Number(sncs?.usable_until) || 0
  return {
    type: "oauth",
    key,
    provider,
    quickProvider: provider,
    // social/AIDP transports take the id_token; both fields carry it
    idToken: jwt,
    access: jwt,
    expires: until ? until * 1000 : 0,
    wsHost,
    wsPath: String(sncs?.ws_path || ""),
    actorArn: String(sncs?.actor_arn || ""),
    deviceId: String(deviceId || ""),
    tenantUrl: String(sncs?.tenant_url || ""),
    // threads are scoped per account: the account key is the stable name
    accountId: key || String(sncs?.actor_arn || sncs?.email || ""),
    awsAccountId: String(sncs?.aws_account_id || ""),
    email: String(sncs?.email || ""),
  }
}

// One backend per account per process. The chat path asks for an account on
// every request, and a fresh backend each time would refresh an ageing token
// once per request (its in-flight refresh is deduplicated per instance), racing
// the store's whole-file writes against each other.
const backends = new Map()

/**
 * The session source behind a magpie account, or null when the account is not
 * one of ours. Both backends answer `ensure()` / `session()` / `outpostId()`
 * and refresh the stored token in place when it is about to expire.
 */
export function backendFor(auth, opts = {}) {
  const key = auth?.type === "api" ? auth.key : undefined
  if (!key) return null
  const dir = storeDir(opts)
  const mode = auth?.metadata?.mode
  if (mode !== OAUTH && mode !== CREDMAN) return null
  const id = `${mode}|${dir}|${key}`
  const hit = backends.get(id)
  if (hit) return hit
  if (mode === OAUTH) {
    const sessions = createSessionStore({ dir: opts.sessionDir })
    const backend = createDirectBackend({
      load: () => sessions.get(key),
      persist: (s) => sessions.set(key, s),
      deviceId: opts.stableDeviceId === false ? undefined : oauthDeviceId(sessions, key),
      fetchImpl: opts.fetchImpl,
      log: opts.log,
    })
    const entry = { key, apiKey: "aws-quick-oauth", backend }
    backends.set(id, entry)
    return entry
  }
  const backend = createCredManBackend({
    fetchImpl: opts.fetchImpl,
    log: opts.log,
    deviceId: opts.stableDeviceId === false ? undefined : credManDeviceId({ dir }),
  })
  const entry = { key, apiKey: "aws-quick-local", backend }
  backends.set(id, entry)
  return entry
}

/**
 * The account behind a backend, ready for one request: the stored token is
 * refreshed first, and the device id resolved (never throws for the id — a
 * session without one is still usable).
 */
export async function accountFor(backend, { key = "", stableDeviceId = true, log = () => {} } = {}) {
  if (!backend) throw new AccountError("this account has no session store; sign in again", { signIn: "expired" })
  await backend.ensure()
  const sncs = await backend.session()
  let deviceId = ""
  if (stableDeviceId) {
    try {
      deviceId = await backend.outpostId()
    } catch (e) {
      log(`[device] ${e?.message ?? e}`)
    }
  }
  return accountView(sncs, { key, deviceId })
}
