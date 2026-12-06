import { isIP } from "node:net";
import { requireCondition } from "./errors.mjs";
import { exactObject, integer } from "./validation.mjs";

/** Internal bounded discovery policy; no public probe/relay service exists. Times are milliseconds. */
export const NETWORK = Object.freeze({
  candidates: 8,
  interfaces: 32,
  commandMs: 8000,
  candidateMs: 3500,
  outputBytes: 16000,
  cleanupMs: 10000,
  elevationMs: 60000,
  pollMs: 200,
  helperPollMs: 1000,
  tokenBytes: 32,
  portMax: 65535,
  manualPortMin: 1024, // Optional local listening port avoids well-known service ports.
});

/** @param {string} address Literal IP only. Unknown/reserved addresses are never advertised as public. */
export function addressScope(address) {
  if (isIP(address) === 4) {
    const [first, second, third] = address.split(".").map(Number); // IPv4 octets for special-use prefix classification.
    if (first === 127) return "loopback";
    if (
      first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)
    )
      return "lan";
    if (first === 100 && second >= 64 && second <= 127) return "shared";
    if (first === 169 && second === 254) return "link";
    if (
      first === 0 ||
      first >= 224 ||
      (first === 192 && second === 0) ||
      (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100))) ||
      (first === 203 && second === 0 && third === 113)
    )
      return "reserved";
    return "public";
  }
  if (isIP(address) === 6) {
    const normalized = new URL(`http://[${address.split("%")[0]}]/`).hostname
      .slice(1, -1)
      .toLowerCase(); // Canonicalize locally; zones may be classified but are rejected separately for publication.
    if (normalized === "::1") return "loopback";
    if (/^f[cd]/.test(normalized)) return "lan";
    if (/^fe[89ab]/.test(normalized)) return "link";
    if (/^[23]/.test(normalized) && !normalized.startsWith("2001:db8:")) return "public";
  }
  return "reserved";
}

/** @param {object} candidate Untrusted connection-code endpoint. */
export function validateCandidate(candidate) {
  exactObject(candidate, ["host", "port"]);
  requireCondition(
    typeof candidate.host === "string" &&
      isIP(candidate.host) !== 0 &&
      !candidate.host.includes("%"),
  );
  requireCondition(!["reserved", "link"].includes(addressScope(candidate.host)));
  integer(candidate.port, 1, NETWORK.portMax);
  return candidate;
}

/** @param {object[]} rows OS addresses with route metric; never accepts a remote path or command.
 * @param {number} port Actual listening port. @param {boolean} ipv6 Whether listener supports IPv6.
 * @param {number} maximum Bounded discovery or publication capacity.
 */
export function interfaceCandidates(rows, port, ipv6 = true, maximum = NETWORK.candidates) {
  const ordered = rows
    .slice(0, NETWORK.interfaces)
    .filter(
      (row) =>
        // row is one bounded native interface record.
        row &&
        typeof row.address === "string" &&
        !row.address.includes("%") &&
        ["lan", "shared", "public"].includes(addressScope(row.address)) &&
        (ipv6 || isIP(row.address) === 4),
    )
    .sort(
      (left, right) =>
        (Number.isFinite(left.metric) ? left.metric : Infinity) -
        (Number.isFinite(right.metric) ? right.metric : Infinity),
    ); // left/right are OS route preference candidates.
  return selectCandidates(
    [...new Map(ordered.map((row) => [row.address, { host: row.address, port }])).values()],
    maximum,
  ); // row has a validated IP, not a display-name identity.
}

/** Reserve each available family/scope before filling remaining slots, retaining original preference.
 * @param {object[]} candidates Already validated, bounded endpoints in preference order.
 * @param {number} maximum Finite publication or discovery limit. */
export function selectCandidates(candidates, maximum = NETWORK.candidates) {
  const unique = [
    ...new Map(
      candidates.map((candidate) => [`${candidate.host}:${candidate.port}`, candidate]),
    ).values(),
  ]; // candidate identifies an endpoint, not a user.
  const groups = new Set(); // Reserve public/LAN/shared addresses in both families.
  const selected = new Set(); // Object identities retain the input ordering after reservation.
  for (const candidate of unique) {
    const group = `${isIP(candidate.host)}:${addressScope(candidate.host)}`; // Family/scope coverage key.
    if (!groups.has(group) && selected.size < maximum) selected.add(candidate);
    groups.add(group);
  }
  for (const candidate of unique) {
    if (selected.size >= maximum) break;
    selected.add(candidate);
  }
  return unique.filter((candidate) => selected.has(candidate));
}

/** Optional GM-only manual forwarding configuration, validated before a listener is created.
 * @param {unknown} value Local form data; never interpreted as a URL, DNS lookup or command. */
export function validateManualNetwork(value) {
  try {
    exactObject(value, ["host", "port", "localPort"]);
    validateCandidate({ host: value.host, port: value.port });
    requireCondition(addressScope(value.host) === "public");
    integer(value.localPort, NETWORK.manualPortMin, NETWORK.portMax);
    return { host: value.host, port: value.port, localPort: value.localPort };
  } catch {
    requireCondition(false, "NETWORK_CONFIG");
  }
}

/** Prefer candidates sharing a local IPv4 subnet; then public, then remaining LAN candidates.
 * @param {object[]} candidates Validated code endpoints. @param {object[]} local Local interface address/netmask records.
 */
export function orderCandidates(candidates, local) {
  /** @param {string} address Valid IPv4 literal. */
  const ipv4Number = (address) =>
    address.split(".").reduce((value, octet) => (value * 256 + Number(octet)) >>> 0, 0); // value accumulates network-order integer; octet is one byte.
  /** @param {object} candidate Validated endpoint to rank without any outbound probe. */
  const rank = (candidate) =>
    local.some(
      (entry) =>
        // entry is OS address/netmask; classification never proves external reachability.
        isIP(candidate.host) === 4 &&
        isIP(entry.address) === 4 &&
        isIP(entry.netmask) === 4 &&
        (ipv4Number(candidate.host) & ipv4Number(entry.netmask)) ===
          (ipv4Number(entry.address) & ipv4Number(entry.netmask)),
    )
      ? 0
      : addressScope(candidate.host) === "public"
        ? 1
        : 2;
  return [...candidates].sort((left, right) => rank(left) - rank(right)); // left/right retain original order for equal preference.
}
