import { BRAND } from "./brand.ts";
import { renameDeep } from "./rename.ts";

/** Packaging settings that identify files or programs, so the rename must not reach them. */
const KEPT_KEYS = new Set(["appImage", "publish", "afterPack", "files", "extraResources"]);

/** The desktop packaging configuration under our name, identifier and artifact names. */
export function brandPackaging(config: Record<string, unknown>): Record<string, unknown> {
  const branded = Object.fromEntries(
    Object.entries(config).map(([key, value]) => [
      key,
      KEPT_KEYS.has(key) ? value : renameDeep(value),
    ]),
  );
  return {
    ...branded,
    appId: BRAND.appId,
    productName: BRAND.name,
    artifactName: `${BRAND.artifactPrefix}-\${version}-\${arch}.\${ext}`,
  };
}
