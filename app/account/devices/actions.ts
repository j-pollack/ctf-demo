"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { approveAgent, revokeAgent } from "@/lib/agents";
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
  revalidatePath("/account/devices");
}

// Answers with the refusal's message rather than throwing, since a production build hides a thrown
// error's message from the page.
export async function approveAgentAction(userCode: string, name: string) {
  try {
    await approveAgent(await headers(), userCode, name);
    return { error: null };
  } catch (error) {
    if (error instanceof GameError) return { error: error.message };
    console.error(
      JSON.stringify({
        event: "agent_approve_failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return { error: "Could not approve that code. Try again." };
  }
}
