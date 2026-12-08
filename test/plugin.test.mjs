// The sign-in half and the seam to the chat half, without the network:
// account mapping, which store an account is served from, and the options the
// chat workflow reads.

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { accountView, AccountError, backendFor, accountFor, CREDMAN, OAUTH } from "../lib/session.mjs"
import { createSessionStore, isDeviceId } from "../lib/auth/oauth.mjs"
import { settings, models, accountModels } from "../lib/chat/settings.mjs"
import { MODES } from "../lib/chat/chat.mjs"
import * as messages from "../lib/chat/messages.mjs"
import * as toolbridge from "../lib/chat/toolbridge.mjs"

const DEVICE = "3f2a9c1e-0b7d-4a51-9c3e-6f0e5d2a1b84"

let dir
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "awsquick-test-"))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const sncs = (over = {}) => ({
  jwt: "test-token",
  ws_host: "127.0.0.1:1",
  tenant_url: "http://127.0.0.1:1",
  actor_arn: "arn:aws:quicksight:us-east-1:123456789012:user/default/ada",
  aws_account_id: "123456789012",
  provider: "social",
  usable_until: Math.floor(Date.now() / 1000) + 3600,
  ...over,
})

describe("an account for the chat pipeline", () => {
  test("a stored session becomes one, with the desktop's device id", () => {
    const a = accountView(sncs(), { key: "oauth-abc", deviceId: DEVICE })
    expect(a.quickProvider).toBe("social")
    expect(a.idToken).toBe("test-token")
    // social transports take the id_token; both fields carry it
    expect(a.access).toBe("test-token")
    expect(a.wsHost).toBe("127.0.0.1:1")
    expect(a.tenantUrl).toBe("http://127.0.0.1:1")
    // threads are scoped per account
    expect(a.accountId).toBe("oauth-abc")
    expect(a.deviceId).toBe(DEVICE)
    expect(a.expires).toBeGreaterThan(Date.now())
  })

  test("a session without a token asks for a new sign-in", () => {
    expect(() => accountView({ ws_host: "h" }, {})).toThrow(AccountError)
    try {
      accountView({ ws_host: "h", id_token: "" }, {})
    } catch (e) {
      expect(e.signIn).toBe("expired")
      expect(e.status).toBe(401)
    }
  })

  test("a session without ws_host also asks for a new sign-in", () => {
    expect(() => accountView({ id_token: "x" }, {})).toThrow(/ws_host/)
  })
})

describe("which store serves an account", () => {
  test("an OAuth account reads and writes the session store", async () => {
    const b = backendFor({ type: "api", key: "oauth-abc", metadata: { mode: OAUTH } }, { sessionDir: dir })
    expect(b.apiKey).toBe("aws-quick-oauth")
    // the store is empty: the account is unusable until signed in again
    await expect(accountFor(b.backend, { key: b.key })).rejects.toThrow()
  })

  test("the Windows store is its own backend", () => {
    const b = backendFor({ type: "api", key: "aws-quick-local", metadata: { mode: CREDMAN } }, { sessionDir: dir })
    expect(b.apiKey).toBe("aws-quick-local")
  })

  test("an account of another provider is not ours", () => {
    expect(backendFor({ type: "oauth", access: "x" }, { sessionDir: dir })).toBeNull()
    expect(backendFor(null, { sessionDir: dir })).toBeNull()
  })

  test("a stored session is served with its device id, refreshed when old", async () => {
    const store = createSessionStore({ dir })
    store.set("oauth-abc", { ...sncs(), device_id: DEVICE })
    const b = backendFor({ type: "api", key: "oauth-abc", metadata: { mode: OAUTH } }, { sessionDir: dir })
    const a = await accountFor(b.backend, { key: b.key })
    expect(a.deviceId).toBe(DEVICE)
    expect(isDeviceId(a.deviceId)).toBe(true)
    // stableDeviceId:false sends none
    const b2 = backendFor({ type: "api", key: "oauth-abc", metadata: { mode: OAUTH } }, { sessionDir: dir, stableDeviceId: false })
    expect((await accountFor(b2.backend, { key: b2.key, stableDeviceId: false })).deviceId).toBe("")
  })
})

describe("the options the workflow reads", () => {
  test("defaults keep Amazon Quick's limits", () => {
    const cfg = settings({})
    expect(cfg.maxFrameBytes).toBe(63_000)
    expect(cfg.toolSpecEvery).toBe(6)
    expect(cfg.defaultModel).toBe("smart")
    expect(cfg.stateful).toBe(true)
    expect(cfg.attachments).toBe(true)
    expect(cfg.stableDeviceId).toBe(true)
  })

  test("durations take a number of seconds or a suffix", () => {
    expect(settings({ request_timeout: 30 }).requestTimeoutMs).toBe(30_000)
    expect(settings({ request_timeout: "2m" }).requestTimeoutMs).toBe(120_000)
    expect(settings({ header_wait: "off" }).headerWaitMs).toBe(0)
  })

  test("the four modes are declared, all able to call tools", () => {
    const listed = models()
    expect(Object.keys(listed)).toEqual([...MODES])
    for (const id of MODES) {
      expect(listed[id].tool_call).toBe(true)
      expect(listed[id].reasoning).toBe(true)
    }
  })

  test("an account's settings remove the modes it may not use", () => {
    const listed = models()
    const out = accountModels(listed, { model_slots: { fast: { enabled: false } }, advanced_mode_enabled: true })
    expect(Object.keys(out)).not.toContain("fast")
    expect(Object.keys(out)).toContain("advanced")
  })
})

describe("the caller's system prompt", () => {
  const PI = [
    "<preamble>You are a coding agent.</preamble>",
    "<rules>Use the tools.</rules>",
    '<skills><available_skills><skill><name>pms-manager</name></skill></available_skills></skills>',
    '<project_context><project_instructions path="/p/AGENTS.md">build with bun</project_instructions></project_context>',
    "<cwd>/p</cwd>",
  ].join("\n\n")

  test("reaches Amazon Quick whole, pi's XML sections included", () => {
    const text = messages.systemText([
      { role: "system", content: PI },
      { role: "user", content: "hi" },
    ])
    expect(text).toBe(PI)
  })

  test("an agent's self-introduction is neutralised, the rest kept", () => {
    const text = messages.systemText([
      { role: "system", content: "You are Claude Code, Anthropic's official CLI for Claude.\n\nKeep this." },
    ])
    expect(text).not.toContain("You are Claude Code")
    expect(text).toContain("This conversation comes from a coding agent")
    expect(text).toContain("Keep this.")
  })

  test("a developer message counts as the system prompt too", () => {
    const text = messages.systemText([
      { role: "developer", content: "A" },
      { role: "system", content: "B" },
    ])
    expect(text).toBe("A\n\nB")
  })
})

describe("the text tool protocol", () => {
  test("a tool call the model writes is parsed out of the text", () => {
    const calls = toolbridge.parseClientToolCalls(
      'Let me look. <client_tool_call>{"name":"read","arguments":{"path":"a.txt"}}</client_tool_call>',
      new Set(["read"]),
    )
    expect(calls.replies.length).toBe(1)
    expect(calls.replies[0].name).toBe("read")
    expect(JSON.parse(calls.replies[0].arguments)).toEqual({ path: "a.txt" })
    expect(calls.text).toBe("Let me look.")
  })

  test("a bare JSON reply is a call too", () => {
    const calls = toolbridge.parseClientToolCalls('{"name":"read","arguments":{"path":"a.txt"}}', new Set(["read"]))
    expect(calls.replies.length).toBe(1)
    expect(calls.replies[0].name).toBe("read")
  })

  test("a call to a tool the request did not offer is not taken", () => {
    const calls = toolbridge.parseClientToolCalls('<client_tool_call>{"name":"bash","arguments":{}}</client_tool_call>', new Set(["read"]))
    expect(calls.replies.length).toBe(0)
  })

  test("the bridge prompt names every tool with its schema", () => {
    const prompt = toolbridge.buildToolBridgePrompt(
      [{ type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
      undefined,
      "auto",
      "",
      true,
      "full",
    )
    expect(prompt).toContain("<client_tool_protocol>")
    expect(prompt).toContain("read")
    expect(prompt).toContain("path")
  })
})
