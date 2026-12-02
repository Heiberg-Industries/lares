import { Page, PageHeader } from "@lares/ui/patterns";
import { requirePage } from "../../../lib/auth";
export const dynamic = "force-dynamic";
export default async function BusinessDataAndCrmPage() {
  await requirePage("admin");
  return <Page className="lares-stack"><PageHeader title="Business data and CRM" description="Where your customer and business records come from. Coming soon." /></Page>;
}
