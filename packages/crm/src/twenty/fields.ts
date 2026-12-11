/** Twenty's field metadata, read once here for the field drop-downs and the mapping check. */
import type { CrmField } from "../contract.js";
import { twentyGet } from "./client.js";

export async function listTwentyFields(): Promise<CrmField[]> {
  const body = await twentyGet<{ data?: { fields?: any[] } }>("/metadata/fields");
  const out: CrmField[] = [];
  for (const f of body?.data?.fields ?? []) {
    const object = String(f?.objectMetadata?.nameSingular ?? f?.objectName ?? "").toLowerCase();
    const kind = object === "person" ? "person" : object === "company" ? "company" : object === "opportunity" ? "deal" : null;
    if (!kind || typeof f?.name !== "string") continue;
    const options = Array.isArray(f?.options)
      ? f.options
          .filter((o: any) => typeof o?.value === "string")
          .map((o: any) => ({ value: String(o.value), label: String(o?.label ?? o.value) }))
      : undefined;
    out.push({ object: kind, name: f.name, label: String(f?.label ?? f.name), kind: String(f?.type ?? ""), ...(options ? { options } : {}) });
  }
  return out;
}
