// Who may connect to the worker at all. Its gateway listens on every address,
// because session containers reach it at their network's gateway, so it closes
// any other connection itself instead of depending on the host's firewall.
import { BlockList, isIP } from "node:net";
import type { Server } from "node:http";

/**
 * Whether an address may connect: this computer, and the comma-separated
 * ranges of WORKER_PEERS, such as "172.16.0.0/12". Unset, every address may.
 * Anything else throws, so a mistake never leaves the gateway open.
 */
export function workerPeers(value: string | undefined) {
  if (value === undefined) return () => true;
  const allowed = new BlockList();
  allowed.addSubnet("127.0.0.0", 8);
  allowed.addAddress("::1", "ipv6");
  for (const range of value.split(",").map((part) => part.trim())) {
    const [address = "", prefix = "", ...rest] = range.split("/");
    const family = isIP(address);
    if (
      !family ||
      rest.length ||
      !/^\d{1,3}$/.test(prefix) ||
      Number(prefix) > (family === 4 ? 32 : 128)
    )
      throw new Error(
        `WORKER_PEERS: "${range}" is not an address range such as 172.16.0.0/12. Separate several with commas; leave the variable out to accept every address.`,
      );
    allowed.addSubnet(address, Number(prefix), family === 4 ? "ipv4" : "ipv6");
  }
  return (address: string | undefined) => {
    // A socket that listens on IPv6 too reports IPv4 peers as ::ffff:a.b.c.d.
    const peer = address?.replace(/^::ffff:(?=\d+\.)/i, "") ?? "";
    const family = isIP(peer);
    return !!family && allowed.check(peer, family === 4 ? "ipv4" : "ipv6");
  };
}

/** Closes refused connections before anything they send is read. */
export function restrictPeers(server: Server, value: string | undefined) {
  const allowed = workerPeers(value);
  server.prependListener("connection", (socket) => {
    if (!allowed(socket.remoteAddress)) socket.destroy();
  });
}
