import { MAKERS_SERVICES } from "@t3tools/shared/makersServices";

const MAKERS_TUNNEL = /(?:^|\.)(?:t3coderelay\.com|t3\.codes)$/;

/** A machine linked over T3 Connect is saved with a tunnel address of the makers. */
export const withoutMakersAddresses = (
  urls: ReadonlyArray<string>,
  makersServices = MAKERS_SERVICES,
): ReadonlyArray<string> =>
  makersServices ? urls : urls.filter((url) => !MAKERS_TUNNEL.test(URL.parse(url)?.hostname ?? ""));
