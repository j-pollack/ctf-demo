import { APIError } from "better-auth/api";
import { agentName } from "./agent-name";
import { auth } from "./auth";
import { db } from "./db";
import { GameError } from "./policy";

export type ConnectedAgent = {
  id: string;
  name: string | null;
  userAgent: string | null;
  createdAt: Date;
  expiresAt: Date;
};

// The member's agents from device login that can still play, newest first.
export async function connectedAgents(userId: string) {
  const { rows } = await db.query<ConnectedAgent>(
    `SELECT id,"agentName" AS name,"userAgent","createdAt","expiresAt" FROM ctf."session"
     WHERE "userId"=$1 AND agent AND "expiresAt">now() ORDER BY "createdAt" DESC`,
    [userId],
  );
  return rows;
}

async function member(headers: Headers) {
  const session = await auth.api.getSession({ headers });
  if (!session || session.user.isAnonymous) throw new GameError("Sign in first.", 401);
  return session.user;
}

// Names and approves a code the signed-in member claimed on the agents page. The name is set first,
// so the agent's session, made on its next poll, carries it. A code another member claimed is
// left unchanged, and the plugin then refuses to approve it.
export async function approveAgent(headers: Headers, userCode: unknown, name: unknown) {
  const user = await member(headers);
  if (typeof userCode !== "string" || !userCode.trim()) throw new GameError("Enter a code.");
  await db.query(
    `UPDATE ctf."deviceCode" SET "agentName"=$1
     WHERE "userCode"=$2 AND "userId"=$3 AND status='pending'`,
    [agentName(name), userCode.trim(), user.id],
  );
  try {
    await auth.api.deviceApprove({ headers, body: { userCode: userCode.trim() } });
  } catch (error) {
    if (!(error instanceof APIError)) throw error;
    const body = error.body as { error_description?: string; message?: string } | undefined;
    throw new GameError(
      body?.error_description || body?.message || "Could not approve that code.",
      error.statusCode,
    );
  }
}

// Ends one agent session of the signed-in member. The session is read from the cookie alone, so an
// agent token cannot revoke agents, and a browser session is never ended here.
export async function revokeAgent(headers: Headers, id: unknown) {
  const user = await member(headers);
  if (typeof id !== "string") throw new GameError("Choose an agent.");
  await db.query(`DELETE FROM ctf."session" WHERE id=$1 AND "userId"=$2 AND agent`, [id, user.id]);
}
