import { Page, PageHeader } from "@lares/ui/patterns";
import { requirePage } from "../../../lib/auth";
export const dynamic = "force-dynamic";
export default async function UpdatesPage() {
  await requirePage("owner");
  return <Page className="lares-stack"><PageHeader title="Updates" description="Which version of Lares is running, and when a newer one is out. Coming soon." /></Page>;
}
