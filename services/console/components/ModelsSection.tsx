import Link from "next/link";
import { Notice, Row, Rows, StatusBadge } from "@lares/ui/patterns";
import { Button } from "@lares/ui/primitives/button";
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@lares/ui/primitives/card";
import type { GatewayStatus } from "@lares/agent-kit/gateway-status";
import type { GatewayStatusView } from "../lib/gateway-status";
import { ModelPicker } from "./ModelPicker";
import { CHANGEABLE_JOBS, recommendedByJob, type ChangeableJob } from "../lib/model-picker";
import type { VendorModelsView } from "../lib/vendor-models";

const when = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
const PURPOSE = { brain: "Brain", writer: "Writer", utility: "Utility", gate: "Gate", embed: "Embed" } as const;
const PURPOSE_STATE = {
  served: "Served", "served-target-hidden": "Served, model not shown by the gateway",
  "not-served": "Not served by this gateway", unknown: "Unknown",
} as const;

function reachability(s: GatewayStatus): { tone: "success" | "attention" | "error" | "quiet"; text: string } {
  switch (s.reachability) {
    case "reachable": return { tone: "success", text: `Reachable at ${when(s.checkedAt)}.` };
    case "not-ready": return { tone: "attention", text: `Running but not ready (its key database is not connected). Checked ${when(s.checkedAt)}.` };
    case "readiness-unreadable": return { tone: "attention", text: `Running, but its readiness answer could not be read. Checked ${when(s.checkedAt)}.` };
    case "unreachable": return { tone: "error", text: `Not reachable at ${when(s.checkedAt)}.` };
    case "not-configured": return { tone: "quiet", text: "No gateway configured." };
  }
}
const DETAILS: Record<Exclude<GatewayStatus["details"]["state"], "ok">, string> = {
  refused: "Details refused by the gateway.",
  invalid: "Details unreadable.",
  unavailable: "Details unavailable: the gateway did not answer.",
  "key-unreadable": "Details unavailable: Lares could not read its gateway key.",
  "not-managed": "Managed outside Lares. Model details are not checked.",
  "aliases-unknown": "Details unavailable: Lares could not read its own alias settings.",
};
const WHOLE = {
  "keeper-unavailable": "Gateway status unavailable: Lares's server helper did not answer.",
  refused: "Gateway status unavailable: the server helper refused the request.",
  invalid: "Gateway status could not be read: the answer was not in the expected form.",
  "sign-in-required": "Sign in to see the model gateway.",
} as const;

/** Read-only. Rendering makes one status read; "Check again" is a plain reload link. Nothing here
 * calls a model or changes anything. */
export function ModelsSection({ view, vendors }: { view: GatewayStatusView; vendors?: VendorModelsView }) {
  const editable = vendors !== undefined && view.kind === "status" && view.status.mode === "managed";
  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>Models</CardTitle>
        <CardDescription>Where Lares sends its model requests, whether the gateway is answering, and which model each job uses.{vendors === undefined && " Nothing here can be changed."}</CardDescription>
        <CardAction>
          <Button variant="outline" size="sm" asChild>
            <Link href="/settings/models-and-keys">Check again</Link>
          </Button>
        </CardAction>
      </CardHeader>
      {view.kind !== "status" ? (
        <CardContent className="lares-stack">
          <Notice error>{WHOLE[view.kind]}</Notice>
        </CardContent>
      ) : (
        <Body status={view.status} usage={view.usage} picker={editable ? vendors : undefined} />
      )}
      <CardFooter>
        <p className="lares-muted">Provider not tested: testing sends a paid request.</p>
      </CardFooter>
    </Card>
  );
}

function Body({ status, usage, picker }: { status: GatewayStatus; usage: Record<string, string[]> | null; picker?: VendorModelsView }) {
  const r = reachability(status);
  const current = Object.fromEntries(CHANGEABLE_JOBS.map(j => {
    const t = status.purposes.find(p => p.purpose === j)?.target;
    return [j, t ? `${t.provider}/${t.model}` : null];
  })) as Record<ChangeableJob, string | null>;
  return (
    <>
      <Rows label="Model gateway">
        <Row
          title="Gateway address"
          description={status.mode === "managed" ? "Run by Lares on this server." : status.mode === "external" ? "Run elsewhere; managed outside Lares." : "Not set."}
          control={<span className="mono">{status.endpoint ?? "None"}</span>}
        />
        <Row
          title="Is it answering?"
          description={r.text}
          control={<StatusBadge tone={status.reachability === "readiness-unreadable" ? "quiet" : r.tone}>{status.reachability === "reachable" ? "Reachable" : status.reachability === "unreachable" ? "Not reachable" : status.reachability === "not-configured" ? "Not configured" : status.reachability === "readiness-unreadable" ? "Readiness unclear" : "Not ready"}</StatusBadge>}
        />
        {status.purposes.map(p => (
          <Row
            key={p.purpose}
            title={<>{PURPOSE[p.purpose]} <span className="mono">{p.alias}</span></>}
            description={
              <>
                {PURPOSE_STATE[p.state]}{p.target ? `: ${p.target.provider} · ${p.target.model}` : ""}
                {" "}
                {usage === null ? "Agents using it: unavailable."
                  : usage[p.alias]?.length ? `Agents using it: ${usage[p.alias]!.join(", ")}.` : "No agent uses it."}
              </>
            }
          />
        ))}
      </Rows>
      {status.mode === "external" && <CardContent><Notice>Your own gateway decides the models.</Notice></CardContent>}
      {picker && (
        <CardContent className="lares-stack">
          <ModelPicker current={current} recommended={recommendedByJob()} vendors={picker.kind === "ok" ? picker.vendors : null} />
          <p className="lares-muted">The Brain model is the installation's main AI key and the Embed name cannot be changed here.</p>
        </CardContent>
      )}
      {(status.details.state !== "ok" || status.details.others.length > 0) && (
        <CardContent className="lares-stack">
          {status.details.state !== "ok" && <Notice error={status.details.state === "refused" || status.details.state === "invalid"}>{DETAILS[status.details.state]}</Notice>}
          {status.details.state === "ok" && status.details.others.length > 0 && (
            <p className="lares-muted">Other models on this gateway: <span className="mono">{status.details.others.join(", ")}</span>{status.details.othersTotal > status.details.others.length ? ` and ${status.details.othersTotal - status.details.others.length} more` : ""}</p>
          )}
        </CardContent>
      )}
    </>
  );
}
