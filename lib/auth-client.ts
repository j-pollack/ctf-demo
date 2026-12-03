import { createAuthClient } from "better-auth/react";
import {
  anonymousClient,
  deviceAuthorizationClient,
  inferAdditionalFields,
  magicLinkClient,
} from "better-auth/client/plugins";
import type { auth } from "./auth";

export const authClient = createAuthClient({
  plugins: [
    anonymousClient(),
    deviceAuthorizationClient(),
    magicLinkClient(),
    inferAdditionalFields<typeof auth>(),
  ],
});
