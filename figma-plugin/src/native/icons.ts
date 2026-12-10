/**
 * Thin re-export: the Phosphor registry lives in `shared/icons.ts` (with its
 * provenance header) so the MCP server compiler can resolve icon names
 * without importing plugin code. This path stays as the plugin-side facade
 * the native builder imports from.
 */
export { PHOSPHOR_ICONS } from "../../../shared/icons";
