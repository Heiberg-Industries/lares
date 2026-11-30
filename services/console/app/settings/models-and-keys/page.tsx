import { Page, PageHeader } from "@lares/ui/patterns";
import { requirePage } from "../../../lib/auth";
export const dynamic = "force-dynamic";
export default async function ModelsAndKeysPage() {
  await requirePage("owner");
  return <Page className="lares-stack"><PageHeader title="Models and keys" description="The AI models your agents use, and the keys that pay for them. Coming soon." /></Page>;
}
