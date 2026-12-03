import { APIError } from "better-auth/api";
import * as z from "zod";
import { agentName } from "./agent-name";

// A member's own agent signs in by device login. Its token is honoured only by player(): see
// lib/http.ts.
export const AGENT_CLIENT_ID = "ctf-agent";

// The plugin deletes the device code just before it creates the agent's session, so the name
// travels from redemption to the session hook here, within the one token request.
// ponytail: in-process map; an approval whose agent never redeems leaves one short entry until
// the instance recycles. Move the name to its own table if that ever matters.
const redeemedNames = new Map<string, string | null>();
export function takeAgentName(deviceCode: unknown) {
  if (typeof deviceCode !== "string") return null;
  const name = redeemedNames.get(deviceCode) ?? null;
  redeemedNames.delete(deviceCode);
  return name;
}

// Adds `client_name` to the device code request: what the agent calls itself. The member sees it
// on the approval page and may change it before approving.
export const agentGrant = {
  requestSchemaFields: { client_name: z.string().max(200).optional() },
  deviceCodeSchemaFields: { agentName: { type: "string", required: false } },
  authorizeRequest: ({ request }: { request: { client_id?: string; client_name?: string } }) => {
    if (request.client_id !== AGENT_CLIENT_ID)
      throw new APIError("BAD_REQUEST", {
        error: "invalid_client",
        error_description: "Invalid client ID",
      });
    return {
      clientId: AGENT_CLIENT_ID,
      deviceCodeFields: { agentName: agentName(request.client_name) },
    };
  },
  assertSessionRedemption: ({ deviceCode }: { deviceCode: Record<string, unknown> }) => {
    if (deviceCode.status === "approved" && typeof deviceCode.deviceCode === "string")
      redeemedNames.set(deviceCode.deviceCode, agentName(deviceCode.agentName));
  },
  getVerificationContext: (deviceCode: Record<string, unknown>) => ({
    agent_name: agentName(deviceCode.agentName),
  }),
} as const;
