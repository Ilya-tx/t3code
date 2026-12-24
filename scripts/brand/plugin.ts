// oxlint-disable effecttsgo/node-builtin-import -- A bundler plugin, read before any app code.
import * as NodeFS from "node:fs";

import { BRAND, FILE_PATCHES, KEPT_FILES } from "./brand.ts";
import { renameText, renameTranslations } from "./rename.ts";

const modulePath = (id: string) => id.replace(/[?#].*$/, "").replaceAll("\\", "/");
const TRANSLATION = /^(.*\/i18n\/translations\/)(?!en\.json$)[\w-]+\.json$/;
const THIRD_PARTY = /\/node_modules\/(?!@t3tools\/)/;

/**
 * Puts the app's name into a bundle, for Vite and Rolldown alike. Two plugins, because patches
 * must run before every other transform and the name after them: translations are
 * looked up by a hash the translation compiler takes of the upstream English text.
 */
export function brandPlugins() {
  return [
    {
      name: "tx:brand-source",
      enforce: "pre" as const,
      transform: {
        order: "pre" as const,
        handler(source: string, id: string) {
          const path = modulePath(id);
          let code = source;
          for (const patch of FILE_PATCHES) {
            if (!path.endsWith(patch.file) || (patch.buildOnly && process.env.VITEST)) continue;
            if (!code.includes(patch.from))
              throw new Error(`brand: ${patch.file} no longer contains ${patch.from}`);
            code = code.replace(patch.from, () => patch.to);
          }
          const [, translations] = TRANSLATION.exec(path) ?? [];
          if (translations !== undefined) {
            code = renameTranslations(code, NodeFS.readFileSync(`${translations}en.json`, "utf8"));
          }
          return code === source ? null : { code, map: null };
        },
      },
      transformIndexHtml: {
        order: "post" as const,
        handler: (html: string) => renameText(html).replace(`${BRAND.name} (Beta)`, BRAND.name),
      },
    },
    {
      name: "tx:brand-name",
      enforce: "post" as const,
      transform: {
        order: "post" as const,
        handler(source: string, id: string) {
          const path = modulePath(id);
          if (THIRD_PARTY.test(path) || KEPT_FILES.some((file) => path.endsWith(file))) return null;
          const code = renameText(source);
          return code === source ? null : { code, map: null };
        },
      },
    },
  ];
}
