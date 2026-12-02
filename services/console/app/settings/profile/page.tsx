import { Page, PageHeader } from "@lares/ui/patterns";
import { requirePage } from "../../../lib/auth";
export const dynamic = "force-dynamic";
export default async function ProfilePage() {
  await requirePage("admin");
  return <Page className="lares-stack"><PageHeader title="Profile" description="Who you are to your agent. Coming soon." /></Page>;
}
