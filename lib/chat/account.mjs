// The account vocabulary the chat pipeline speaks, shaped by this plugin.
//
// The workflow layer (lib/chat/) was written for magpie's built-in OAuth
// accounts; this plugin keeps its own signed-in accounts (lib/auth/, taken
// from magpie-aws-quick), so the few symbols the pipeline needs about an
// account are defined here instead of in an OAuth flow of its own.
//
// An "account" — what lib/chat calls `auth` — is the object lib/session.mjs
// builds: { provider, quickProvider, idToken, access, wsHost, wsPath,
// actorArn, deviceId, tenantUrl, accountId, awsAccountId }.

import { isDeviceId } from "../auth/oauth.mjs"

// The WebSocket path a Gateway tenant's chat uses. This plugin signs in the
// desktop way (social / IAM Identity Center tenants), which take the one path
// below, so the constant exists only because the pipeline branches on it.
export const GATEWAY_WS_PATH = "/ws/service/SpaceNeedleConversationService/operation/ChatBidirectionalStream"

export { isDeviceId }

const PROVIDERS = ["social", "enterprise", "gateway", "social_gateway"]

export function normalizedProvider(provider) {
  const p = String(provider ?? "").trim().toLowerCase()
  return PROVIDERS.includes(p) ? p : "social"
}

export function normalizedStage(stage) {
  const s = String(stage ?? "").trim().toLowerCase()
  return ["prod", "beta", "integ", "dev"].includes(s) ? s : "prod"
}

export const isEnterpriseDiscovery = (provider) => provider === "enterprise" || provider === "gateway"
