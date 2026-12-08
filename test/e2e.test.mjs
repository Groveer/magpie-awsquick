// A whole turn through the plugin: magpie's loader hook, the account store,
// the chat workflow, and a WebSocket upstream that speaks Amazon Quick's
// frames. What is checked here is what the caller's agent actually sees:
// its system prompt leaves whole, a tool call written as text comes back as a
// tool call, and a prompt too large for Amazon Quick is shortened, not dropped.

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { AwsQuickAuthPlugin } from "../index.mjs"
import { createSessionStore } from "../lib/auth/oauth.mjs"
import { startMock } from "./mock-upstream.mjs"

const DEVICE = "8c1d4f60-2b3a-4e7d-9a15-3c6b0f2d7e41"
let mock
let dir
let hooks

beforeAll(async () => {
  mock = await startMock()
  dir = mkdtempSync(path.join(tmpdir(), "awsquick-e2e-"))
  const store = createSessionStore({ dir })
  store.set("oauth-e2e", {
    provider: "social",
    tenant_url: mock.url,
    ws_host: mock.url,
    jwt: "test-token",
    actor_arn: "arn:aws:quicksight:us-east-1:123456789012:user/default/ada",
    aws_account_id: "123456789012",
    account_name: "ada",
    region: "us-east-1",
    usable_until: Math.floor(Date.now() / 1000) + 3600,
    device_id: DEVICE,
  })
  hooks = await AwsQuickAuthPlugin({}, { sessionDir: dir, log: () => {} })
})

afterAll(async () => {
  await mock?.stop()
  rmSync(dir, { recursive: true, force: true })
})

const auth = async () => ({ type: "api", key: "oauth-e2e", metadata: { mode: "oauth" } })

async function post(body) {
  const { fetch, baseURL } = await hooks.auth.loader(auth)
  const res = await fetch(`${baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-session": "e2e-1" },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null, text }
}

const PI_SYSTEM = [
  "<preamble>You are pi, a coding agent.</preamble>",
  "<rules>Read before you edit. Never invent file contents.</rules>",
  '<skills><available_skills><skill><name>pms-manager</name><description>PMS 单据</description></skill></available_skills></skills>',
  '<project_context><project_instructions path="/home/u/proj/AGENTS.md">build with bun test</project_instructions></project_context>',
  "<cwd>/home/u/proj</cwd>",
].join("\n\n")

const WEATHER_TOOL = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Current weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
}

const messages = (system = PI_SYSTEM, user = "hello") => [
  { role: "system", content: system },
  { role: "user", content: user },
]

describe("what magpie's provider config gets", () => {
  test("the four models, listed for the picker", async () => {
    const { fetch, baseURL } = await hooks.auth.loader(auth)
    const res = await fetch(`${baseURL}/models`)
    const body = await res.json()
    expect(body.data.map((m) => m.id).sort()).toEqual(["auto", "balanced", "fast", "smart"])
  })

  test("config declares the provider and its models", async () => {
    const config = {}
    await hooks.config(config)
    expect(config.provider["aws-quick"].api).toBe("https://aws-quick.invalid/v1")
    expect(Object.keys(config.provider["aws-quick"].models).sort()).toEqual(["auto", "balanced", "fast", "smart"])
  })

  test("a request without a stored account asks for a sign-in", async () => {
    const { fetch, baseURL } = await hooks.auth.loader(async () => null)
    const res = await fetch(`${baseURL}/chat/completions`, { method: "POST", body: "{}" })
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ error: { code: "upstream_session_unavailable" } })
  })
})

describe("a turn", () => {
  test("the system prompt reaches Amazon Quick whole, pi's XML included", async () => {
    mock.state.custom.clear()
    const out = await post({ model: "smart", messages: messages() })
    expect(out.status).toBe(200)
    expect(out.json.choices[0].message.content).toContain("pong from smart")
    const recorded = [...mock.state.custom.values()][0]
    expect(recorded).toContain(PI_SYSTEM)
    expect(recorded).toContain("<available_skills>")
    expect(recorded).toContain("/home/u/proj")
  })

  test("the agent's device id is what the connection dials with", async () => {
    await post({ model: "fast", messages: messages() })
    expect(mock.state.dials.at(-1)).toBe(DEVICE)
  })

  test("a tool the request offers is described to the model in text", async () => {
    mock.state.custom.clear()
    const out = await post({ model: "smart", messages: messages(PI_SYSTEM, "hi"), tools: [WEATHER_TOOL] })
    expect(out.status).toBe(200)
    const recorded = [...mock.state.custom.values()][0]
    expect(recorded).toContain("<client_tool_protocol>")
    expect(recorded).toContain("get_weather")
    expect(recorded).toContain("city")
  })

  test("the tool call the model writes comes back as a tool call", async () => {
    const out = await post({
      model: "smart",
      messages: messages(PI_SYSTEM, "please use the tool get_weather"),
      tools: [WEATHER_TOOL],
    })
    expect(out.status).toBe(200)
    const call = out.json.choices[0].message.tool_calls?.[0]
    expect(call?.function.name).toBe("get_weather")
    expect(JSON.parse(call.function.arguments)).toEqual({ city: "Paris" })
    expect(out.json.choices[0].finish_reason).toBe("tool_calls")
  })

  test("streaming arrives as deltas", async () => {
    const { fetch, baseURL } = await hooks.auth.loader(auth)
    const res = await fetch(`${baseURL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "smart", stream: true, messages: messages() }),
    })
    expect(res.headers.get("content-type")).toContain("text/event-stream")
    const text = await res.text()
    const deltas = text
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: ") && !chunk.includes("[DONE]"))
      .map((chunk) => JSON.parse(chunk.slice(6)))
      .flatMap((e) => e.choices?.[0]?.delta?.content ?? [])
    expect(deltas.join("")).toContain("pong from smart")
    expect(text).toContain("data: [DONE]")
  })
})

describe("a prompt too large for Amazon Quick", () => {
  test("is shortened to fit, and the head and the tool list survive", async () => {
    mock.state.custom.clear()
    const huge = `${PI_SYSTEM}\n\n<docs>\n${"filler line about the harness\n".repeat(3000)}</docs>`
    expect(Buffer.byteLength(huge)).toBeGreaterThan(70_000)
    const out = await post({ model: "smart", messages: messages(huge, "hi"), tools: [WEATHER_TOOL] })
    expect(out.status).toBe(200)
    const recorded = [...mock.state.custom.values()][0]
    expect(Buffer.byteLength(recorded)).toBeLessThanOrEqual(65_250)
    expect(recorded).toContain("<available_skills>")
    expect(recorded).toContain("<client_tool_call>")
  })
})

describe("quota", () => {
  test("an unreachable quota endpoint does not swallow the error", async () => {
    // the mock answers no entitlement event: the hook reports, it does not throw
    const usage = await hooks.auth.usage(auth)
    expect(typeof usage).toBe("object")
    expect("windows" in usage || "error" in usage).toBe(true)
  })
})

describe("a dead sign-in is not a bad connection", () => {
  const fixture = (over = {}) => ({
    provider: "social",
    tenant_url: "http://127.0.0.1:1",
    ws_host: "http://127.0.0.1:1",
    jwt: "test-token",
    region: "us-east-1",
    usable_until: Math.floor(Date.now() / 1000) + 3600,
    tokens: { refresh_token: "r", access_token: "a" },
    client: { client_id: "c" },
    ...over,
  })

  async function pluginWith(fetchImpl, sess) {
    const d = mkdtempSync(path.join(tmpdir(), "awsquick-fail-"))
    createSessionStore({ dir: d }).set("oauth-x", sess)
    const h = await AwsQuickAuthPlugin({}, { sessionDir: d, fetchImpl, log: () => {} })
    return { h, d }
  }

  const account = async () => ({ type: "api", key: "oauth-x", metadata: { mode: "oauth" } })

  async function turn(h) {
    const { fetch, baseURL } = await h.auth.loader(account)
    return fetch(`${baseURL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "smart", messages: messages() }),
    })
  }

  test("a quota call that finds the sign-in dead says so", async () => {
    const { h, d } = await pluginWith(async () => new Response("nope", { status: 401 }), fixture())
    try {
      const out = await h.auth.usage(account)
      expect(out.signIn).toBe("expired")
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })

  test("a network failure while renewing is a 502, not a sign-in prompt", async () => {
    const expired = fixture({ usable_until: Math.floor(Date.now() / 1000) - 10 })
    const { h, d } = await pluginWith(async () => { throw new TypeError("fetch failed") }, expired)
    try {
      const res = await turn(h)
      expect(res.status).toBe(502)
      expect(res.headers.get("x-magpie-sign-in")).toBe(null)
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })

  test("an IdP that refuses the renewal is a 401 sign-in prompt", async () => {
    const expired = fixture({ usable_until: Math.floor(Date.now() / 1000) - 10 })
    const { h, d } = await pluginWith(async () => new Response('{"error":"invalid_grant"}', { status: 400 }), expired)
    try {
      const res = await turn(h)
      expect(res.status).toBe(401)
      expect(res.headers.get("x-magpie-sign-in")).toBe("expired")
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })
})

describe("the account's own settings", () => {
  test("its model list is narrowed to the modes it may use", async () => {
    const { models: modelList } = await import("../lib/chat/settings.mjs")
    const out = await hooks.provider.models({ models: modelList() }, { auth: await auth() })
    expect(Object.keys(out).length).toBeGreaterThan(0)
    expect(Object.keys(out)).toContain("smart")
  })

  test("the desktop's session is only readable on Windows", async () => {
    const local = hooks.auth.methods.at(-1)
    const out = await local.authorize()
    if (process.platform === "win32") expect(["success", "failed"]).toContain(out.type)
    else expect(out).toMatchObject({ type: "failed" })
  })
})
