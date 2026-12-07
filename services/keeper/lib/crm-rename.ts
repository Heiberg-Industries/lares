/**
 * One-time conversion of a stored agent definition from the old CRM capability name to `crm`.
 * Pure: it only reshapes parsed JSON. The keeper start-up step (definitions.ts) feeds the result
 * through the normal save path, so validation, the never-widen check and the hash all run as usual.
 * Safe to run twice: a definition with no old name comes back unchanged (same object).
 */
const OLD = 'twenty';
const NEW = 'crm';

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

function renameRequirements(requires: unknown): { value: unknown; changed: boolean } {
    if (!Array.isArray(requires)) return { value: requires, changed: false };
    let changed = false;
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (const entry of requires) {
        if (isObject(entry) && entry.capability === OLD) {
            changed = true;
            const renamed = { ...entry, capability: NEW };
            if (requires.some(e => isObject(e) && e.capability === NEW)) continue; // an explicit new entry already says it
            const key = JSON.stringify(renamed);
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(renamed);
        } else out.push(entry);
    }
    return { value: out, changed };
}

export function renameCrmInDefinition(raw: unknown): { definition: unknown; changed: boolean } {
    if (!isObject(raw)) return { definition: raw, changed: false };
    let changed = false;
    const next: Json = { ...raw };
    const grants = renameRequirements(raw.grants);
    if (grants.changed) { next.grants = grants.value; changed = true; }
    if (isObject(raw.autonomy) && Object.hasOwn(raw.autonomy, OLD)) {
        const { [OLD]: oldLevel, ...rest } = raw.autonomy;
        next.autonomy = Object.hasOwn(rest, NEW) ? rest : { ...rest, [NEW]: oldLevel };
        changed = true;
    }
    if (Array.isArray(raw.skills)) {
        let skillsChanged = false;
        const skills = raw.skills.map(skill => {
            if (!isObject(skill)) return skill;
            const requires = renameRequirements(skill.requires);
            if (!requires.changed) return skill;
            skillsChanged = true;
            return { ...skill, requires: requires.value };
        });
        if (skillsChanged) { next.skills = skills; changed = true; }
    }
    return changed ? { definition: next, changed } : { definition: raw, changed: false };
}
