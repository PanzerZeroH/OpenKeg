import tls from "node:tls";
import { createHash, timingSafeEqual } from "node:crypto";
import { ENGINE } from "../shared/limits.mjs";
import { DomainError } from "../shared/errors.mjs";

/** Certificate-pinned transport primitive. Room/password authorization belongs to RoomHost.
 * @param {object} options Trusted parsed endpoint: host, port, fingerprint, signal.
 * @returns {Promise<import('node:tls').TLSSocket>} Verified channel; caller owns close/destroy.
 */
export function connectPinned(options) {
  return new Promise((resolve, reject) => {
    // resolve exposes only a verified channel; reject exposes a sanitized error.
    if (!/^[a-f0-9]{64}$/.test(options.fingerprint)) {
      reject(new DomainError("AUTH"));
      return;
    }
    const socket = tls.connect({
      host: options.host,
      port: options.port,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      rejectUnauthorized: false,
      ALPNProtocols: ["trpg-1"],
    }); // Self-signed certificate validated by pin before any application payload.
    const deadline = setTimeout(
      () => socket.destroy(new DomainError("UNREACHABLE")),
      ENGINE.requestTimeoutMs,
    ); // Handshake is bounded.
    /** Abort destroys transport and releases its native socket. */
    const abort = () => socket.destroy(new DomainError("CANCELLED"));
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    socket.once("error", reject);
    socket.once("close", () => {
      clearTimeout(deadline);
      options.signal?.removeEventListener("abort", abort);
    });
    socket.once("secureConnect", () => {
      const certificate = socket.getPeerCertificate(true); // Peer DER certificate comes from completed TLS handshake.
      const actual = certificate.raw && createHash("sha256").update(certificate.raw).digest(); // SHA-256 server identity.
      if (
        !actual ||
        !timingSafeEqual(actual, Buffer.from(options.fingerprint, "hex")) ||
        socket.alpnProtocol !== "trpg-1"
      ) {
        socket.destroy(new DomainError("AUTH"));
        return;
      }
      clearTimeout(deadline);
      resolve(socket);
    });
  });
}
