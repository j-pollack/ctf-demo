import { redirect } from "next/navigation";

// The menu's Settings is the account page; agents live under it at /settings/devices.
export default function Settings() {
  redirect("/account");
}
