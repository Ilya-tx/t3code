/**
 * Whether features that contact T3 Tools may run: telemetry, T3 Connect and its sign-in, push,
 * the remote model manifest, triage, feedback and `t3` lookups on npm.
 *
 * On in the source, so the upstream tests cover the upstream behaviour. `scripts/brand/brand.ts`
 * turns it off in every TX build, and `scripts/brand/network-check.sh` proves that on the result.
 */
export const MAKERS_SERVICES: boolean = true;

/**
 * Chats hold links to the makers' hosted app. They are read as chats and opened in this app, so
 * recognising them contacts nobody.
 */
export const MAKERS_HOSTED_APP_URL = "https://app.t3.codes";
