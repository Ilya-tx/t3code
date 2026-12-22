import { buildHostedPairingUrl, configuredHostedAppUrl } from "../../hostedPairing";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { MAKERS_SERVICES } from "@t3tools/shared/makersServices";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";

export function resolveDesktopPairingUrl(endpointUrl: string, credential: string): string {
  const url = new URL(endpointUrl);
  url.pathname = "/pair";
  return setPairingTokenOnUrl(url, credential).toString();
}

export function resolveHostedPairingUrl(
  endpointUrl: string,
  credential: string,
  makersServices = MAKERS_SERVICES,
): string | null {
  const url = new URL(endpointUrl);
  const hostedApp = makersServices || configuredHostedAppUrl() !== DEFAULT_HOSTED_APP_URL;
  if (url.protocol !== "https:" || !hostedApp) {
    return null;
  }

  return buildHostedPairingUrl({
    host: endpointUrl,
    token: credential,
  });
}
