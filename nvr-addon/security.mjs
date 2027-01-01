export const SUPERVISOR_IP = "172.30.32.2";

export function isAllowedAddress(address) {
  if (typeof address !== "string" || !address) {
    return false;
  }

  const normalized = address.startsWith("::ffff:") ? address.slice(7) : address;

  return normalized === SUPERVISOR_IP;
}
