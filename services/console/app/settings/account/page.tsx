import { Notice, Page, PageHeader, Row, Rows } from "@lares/ui/patterns";
import { Button } from "@lares/ui/primitives/button";
import { Card } from "@lares/ui/primitives/card";
import Link from "next/link";
import { requirePage, consoleLevel, memberAuditAddress } from "../../../lib/auth";
import { signOutEverywhere } from "../../actions/members";
import { PrivateMetadataDeviceSection } from "../../../components/PrivateMetadataDeviceSection";
import { OutsideDiscoverySection } from "../../../components/OutsideDiscoverySection";
export const dynamic = "force-dynamic";

/** The Mac helper for private contacts and messages cannot be installed yet, so owners are not shown its setup. Flip this when the helper ships. */
const SHOW_MAC_HELPER = false;

/** What each stored role means, in a sentence. An unknown role is said plainly rather than shown as its stored word. */
const ROLE_WORDS: Record<string, string> = {
  owner: "You are an owner.",
  admin: "You are an admin.",
  member: "You are a member.",
  restricted: "You are a member with limited access.",
};

export default async function MembershipPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const member = await requirePage("member");
  const level = consoleLevel(member);
  const email = await memberAuditAddress(member.id).catch(() => null);
  // Set by lib/auth.ts when someone opens a page above their level by its address.
  const refused = (await searchParams).refused !== undefined;
  return <Page width="narrow" className="lares-stack">
    <PageHeader title="Account" />
    {refused && <Notice tone="needs-you">You were brought here because the page you opened is not allowed for your role. {level === "admin" ? "Creating and editing agents, members and roles, backups and the general settings are for the owner of this installation." : "It is for the owner of this installation, or a person the owner made an admin."}</Notice>}
    <Card>
      <Rows label="Signed in">
        <Row title="Signed in as" description={ROLE_WORDS[member.role] ?? "Your kind of membership could not be read."}
          control={<span className="mono">{email ?? "Email unavailable"}</span>} />
        {level === "member" && <Row title="Leaving" description="To leave this installation, ask the owner to remove you." />}
      </Rows>
    </Card>
    <p className="lares-field-hint">Private chat is available with the agents you may use; it does not open other people's conversations, accounts or private files. Connect your own accounts under <Link href="/settings/your-accounts">Your accounts</Link>.</p>
    {SHOW_MAC_HELPER && <PrivateMetadataDeviceSection />}
    <details className="lares-stack">
      <summary>Advanced: look up what a connected outside tool can do</summary>
      <OutsideDiscoverySection memberId={member.id} />
    </details>
    <div className="lares-actions">
      <form method="post" action="/api/auth/logout"><Button type="submit" variant="outline">Sign out</Button></form>
      <form action={signOutEverywhere}><Button type="submit" variant="outline">Sign out everywhere</Button></form>
    </div>
  </Page>;
}
