/**
 * Starting values for the owner's pipeline purposes, read only while the owner has saved no field
 * choices (see `startingFieldMapping`). `CRM_BRANDS` is a JSON array of
 * `{ "id": "EXACT_PIPELINE_VALUE", "description": "one line" }`. Once the owner saves their choices on
 * the CRM page, the purpose of each pipeline lives there and this value is no longer read. A
 * `closingSteps` entry in an older value is ignored: it never said which stage meant won and which lost.
 */
export interface CrmBrand {
  id: string;
  description: string;
}

export function crmBrands(env: Record<string, string | undefined> = process.env): CrmBrand[] {
  const raw = env["CRM_BRANDS"];
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("not an array");
    const brands: CrmBrand[] = [];
    for (const item of parsed) {
      const rec = item as { id?: unknown; description?: unknown };
      if (typeof rec?.id !== "string" || rec.id.trim() === "") throw new Error("an entry has no id");
      if (brands.some((brand) => brand.id === rec.id)) throw new Error(`duplicate track annotation for ${rec.id}`);
      brands.push({
        id: rec.id,
        description: typeof rec.description === "string" ? rec.description.trim() : "",
      });
    }
    return brands;
  } catch (e) {
    console.warn(`CRM_BRANDS is not a JSON array of track annotation entries (${(e as Error).message}); no starting purposes are used`);
    return [];
  }
}
