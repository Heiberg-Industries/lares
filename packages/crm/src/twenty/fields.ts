/** Twenty's field metadata, read once here for the field drop-downs and the mapping check.
 *  Read from `GET /rest/metadata/objects`: `{ data: [object, ...], pageInfo }`, where each object
 *  carries `nameSingular` and a `fields` array (`name`, `label`, `type`, and for a select field
 *  `options` of `{ value, label, ... }`). The answer is paged, so `pageInfo` is followed. */
import type { CrmField } from "../contract.js";
import { twentyGet } from "./client.js";

const MAX_PAGES = 20;

export function fieldsFromObjects(objects: unknown): CrmField[] {
  const out: CrmField[] = [];
  if (!Array.isArray(objects)) return out;
  for (const obj of objects as any[]) {
    const name = String(obj?.nameSingular ?? "").toLowerCase();
    const object = name === "person" ? "person" : name === "company" ? "company" : name === "opportunity" ? "deal" : null;
    if (!object || !Array.isArray(obj?.fields)) continue;
    for (const f of obj.fields as any[]) {
      if (typeof f?.name !== "string") continue;
      const options = Array.isArray(f?.options)
        ? f.options
            .filter((o: any) => typeof o?.value === "string")
            .map((o: any) => ({ value: String(o.value), label: String(o?.label ?? o.value) }))
        : undefined;
      out.push({ object, name: f.name, label: String(f?.label ?? f.name), kind: String(f?.type ?? ""), ...(options ? { options } : {}) });
    }
  }
  return out;
}

export async function listTwentyFields(): Promise<CrmField[]> {
  const out: CrmField[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const path: string = cursor ? `/metadata/objects?starting_after=${encodeURIComponent(cursor)}` : "/metadata/objects";
    const body: { data?: unknown; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } = await twentyGet(path);
    out.push(...fieldsFromObjects(body?.data));
    const next = body?.pageInfo?.hasNextPage ? body.pageInfo.endCursor : null;
    if (!next) break;
    cursor = next;
  }
  return out;
}
