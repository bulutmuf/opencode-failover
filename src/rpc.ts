import { Rpc } from "@opencode/plugin/rpc"
import type { SharedKeyState, SharedProviderState, SharedState } from "./lib/shared.ts"

export type { SharedKeyState, SharedProviderState, SharedState }

export interface ResetPoolInput {
  providerID?: string
}

export interface ResetPoolOutput {
  reset: string[]
}

export interface FailoverNoticeEvent {
  level: "info" | "warning" | "error"
  providerID: string
  message: string
  sessionID?: string
}

const SHARED_STATE_SCHEMA = {
  type: "object",
  properties: {
    version: { type: "string" },
    updatedAt: { type: "number" },
    providers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          keys: {
            type: "array",
            items: {
              type: "object",
              properties: {
                key: { type: "string" },
                status: { type: "string", enum: ["active", "quarantined", "disabled"] },
                weight: { type: "number" },
                quarantinedUntil: { type: "number" },
                consecutiveErrors: { type: "number" },
                lastErrorAt: { type: "number" },
                lastErrorMessage: { type: "string" },
                retryAfterMs: { anyOf: [{ type: "number" }, { type: "null" }] },
              },
              required: [
                "key",
                "status",
                "weight",
                "quarantinedUntil",
                "consecutiveErrors",
                "lastErrorAt",
                "lastErrorMessage",
                "retryAfterMs",
              ],
              additionalProperties: false,
            },
          },
        },
        required: ["id", "name", "keys"],
        additionalProperties: false,
      },
    },
  },
  required: ["version", "updatedAt", "providers"],
  additionalProperties: false,
} as const

export const FailoverRpc = Rpc.define({
  id: "opencode-failover",
  methods: {
    getPoolState: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: SHARED_STATE_SCHEMA,
    },
    resetPool: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          reset: {
            type: "array",
            items: { type: "string" },
          },
        },
        required: ["reset"],
        additionalProperties: false,
      },
    },
  },
  events: {
    notice: {
      schema: {
        type: "object",
        properties: {
          level: { type: "string", enum: ["info", "warning", "error"] },
          providerID: { type: "string" },
          message: { type: "string" },
          sessionID: { type: "string" },
        },
        required: ["level", "providerID", "message"],
        additionalProperties: false,
      },
    },
    stateChanged: {
      schema: SHARED_STATE_SCHEMA,
    },
  },
})
