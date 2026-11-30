import { redirect } from "next/navigation";
import { requirePage } from "../../lib/auth";
export const dynamic = "force-dynamic";
/** Activity opens on its first tab. */
export default async function ActivityPage() {
  await requirePage("admin");
  redirect("/activity/permission-checks");
}
