import { Page, PageHeader } from "@lares/ui/patterns";
import { Card } from "@lares/ui/primitives/card";
import { requirePage } from "../../lib/auth";
export const dynamic = "force-dynamic";
/** One plain page behind the sidebar's "Open alpha" marker. The sentence is the same word for word in the README, the install guide and the bug form. */
export default async function OpenAlphaPage() {
  await requirePage("member");
  return (
    <Page className="lares-stack">
      <PageHeader title="Open alpha" description="Open alpha. Lares works, but expect rough edges. Try it on a server you can throw away. Help is best effort." />
      <Card className="lares-stack">
        <h2>Who it is for</h2>
        <p>People who are comfortable running their own server and who want to help shape Lares by trying it early.</p>
        <h2>What to expect</h2>
        <p>Things work, but some parts are rough and some steps are manual. Features and settings can change between releases. Keep it on a server you can throw away, and think before you connect real accounts.</p>
        <h2>How to report a problem</h2>
        <p>
          Open an issue on{" "}
          <a href="https://github.com/Heiberg-Industries/lares/issues" target="_blank" rel="noreferrer">GitHub</a>. Reports are public, so leave out
          passwords, customer content and private addresses. Report security problems privately, as described in the{" "}
          <a href="https://github.com/Heiberg-Industries/lares/security/advisories/new" target="_blank" rel="noreferrer">security policy</a>.
        </p>
      </Card>
    </Page>
  );
}
