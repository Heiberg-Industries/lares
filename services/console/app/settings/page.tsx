import { redirect } from "next/navigation";
import { consoleLevel, requirePage } from "../../lib/auth";
export const dynamic = "force-dynamic";
/** Settings opens on the first page the person may use: Profile, or for a member Your accounts. */
export default async function SettingsPage() {
  const member = await requirePage("member");
  redirect(consoleLevel(member) === "member" ? "/settings/your-accounts" : "/settings/profile");
}
