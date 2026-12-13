// Copy of `urlPattern` in the backend (`utils/server-host-validators.ts`):
// the host of every protocol except heartbeat is checked against it. Keep
// the two equal — a stricter copy refuses valid files, a looser one lets
// apply stop half-way on the backend's 400.
export const HOST_PATTERN =
  /^(https?:\/\/)?((([a-zA-Z0-9\u00a1-\uffff-]+|xn--[a-zA-Z0-9-]+)\.)+(xn--[a-zA-Z0-9-]+|[a-zA-Z\u00a1-\uffff]{2,})|((25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?))|(\[(?:([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4][0-9]|[01]?[0-9][0-9]?)(\.|$)){3}|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4][0-9]|[01]?[0-9][0-9]?)(\.|$)){3}))|([0-9a-fA-F]{1,4}:){1,5}:((25[0-5]|(2[0-4][0-9]|[01]?[0-9][0-9]?)(\.|$)){3}))\]))(?::(6553[0-5]|655[0-2]\d|65[0-4]\d{2}|6[0-4]\d{3}|[1-5]\d{4}|[1-9]\d{0,3}))?(\/[^\s#?]*)?(\?[^\s#]*)?(#[^\s]*)?$/;

const DNS_NAME_PATTERN =
  /^(https?:\/\/)?((([a-zA-Z0-9_\u00a1-\uffff-]+|xn--[a-zA-Z0-9-]+)\.)+(xn--[a-zA-Z0-9-]+|[a-zA-Z\u00a1-\uffff]{2,}))(?::(6553[0-5]|655[0-2]\d|65[0-4]\d{2}|6[0-4]\d{3}|[1-5]\d{4}|[1-9]\d{0,3}))?(\/[^\s#?]*)?(\?[^\s#]*)?(#[^\s]*)?$/;

/** Allows service record labels with `_` (e.g. `_dmarc.example.com`) for DNS monitors. */
export function isValidDnsHost(host: string): boolean {
  if (HOST_PATTERN.test(host)) return true;
  const hostLabel =
    host
      .trim()
      .replace(/^https?:\/\//i, '')
      .split(/[/:?#]/)[0] ?? '';
  return hostLabel.includes('_') && DNS_NAME_PATTERN.test(host);
}
