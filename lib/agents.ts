import { auth } from "./auth";
import { db } from "./db";
import { GameError } from "./policy";

export type ConnectedAgent = {
  id: string;
  userAgent: string | null;
  createdAt: Date;
  expiresAt: Date;
};

// The member's agents from device login that can still play, newest first.
export async function connectedAgents(userId: string) {
  const { rows } = await db.query<ConnectedAgent>(
    `SELECT id,"userAgent","createdAt","expiresAt" FROM ctf."session"
     WHERE "userId"=$1 AND agent AND "expiresAt">now() ORDER BY "createdAt" DESC`,
    [userId],
  );
  return rows;
}

// Ends one agent session of the signed-in member. The session is read from the cookie alone, so an
// agent token cannot revoke agents, and a browser session is never ended here.
export async function revokeAgent(headers: Headers, id: unknown) {
  const session = await auth.api.getSession({ headers });
  if (!session || session.user.isAnonymous) throw new GameError("Sign in first.", 401);
  if (typeof id !== "string") throw new GameError("Choose an agent.");
  await db.query(`DELETE FROM ctf."session" WHERE id=$1 AND "userId"=$2 AND agent`, [
    id,
    session.user.id,
  ]);
}
