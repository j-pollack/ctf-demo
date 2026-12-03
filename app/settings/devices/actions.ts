"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { revokeAgent } from "@/lib/agents";
import { GameError } from "@/lib/policy";

// Every export of a "use server" file is a public endpoint: revokeAgent checks the member itself.
export async function revokeAgentAction(formData: FormData) {
  try {
    await revokeAgent(await headers(), formData.get("id"));
  } catch (error) {
    if (!(error instanceof GameError))
      console.error(
        JSON.stringify({
          event: "agent_revoke_failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  }
  revalidatePath("/settings/devices");
}
