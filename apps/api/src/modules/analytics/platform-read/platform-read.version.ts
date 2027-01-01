import { runDefinitionVersion } from "../refresh/refresh.slots";

/** The one definition version the registry serves, or null when the registry is mixed (nothing is then served as a total). */
export function runDefinitionVersionOrNull(): number | null {
    try { return runDefinitionVersion(); } catch { return null; }
}
