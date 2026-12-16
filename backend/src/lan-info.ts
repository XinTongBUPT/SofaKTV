import { execSync, spawn, type ChildProcess } from "node:child_process";
import { hostname, networkInterfaces, platform } from "node:os";

const VIRTUAL_IFACE_RE = /^(utun|tun|tap|wg|ppp|docker|veth|br-|bridge|vmnet|vboxnet|lo)/i;

function ifacePriority(name: string): number {
  if (/^(en0|eth0|wlan0|wi-?fi)$/i.test(name)) return 0;
  if (VIRTUAL_IFACE_RE.test(name)) return 2;
  return 1;
}

/**
 * Return IPv4 LAN addresses sorted with physical Wi-Fi/Ethernet adapters first,
 * ignoring loopback and APIPA 169.254.x.x link-local addresses.
 */
export function getLanIps(): string[] {
  const nets = networkInterfaces();
  const candidates: Array<{ address: string; priority: number }> = [];
  for (const [name, ifaces] of Object.entries(nets)) {
    if (!ifaces) continue;
    const priority = ifacePriority(name);
    for (const net of ifaces) {
      if (net.family !== "IPv4" || net.internal) continue;
      if (net.address.startsWith("169.254.")) continue;
      candidates.push({ address: net.address, priority });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority);
  return candidates.map((c) => c.address);
}

let cachedLocalDomain: string | null | undefined;
let activeMdnsAlias: string | null = null;

/** Format an HTTP origin cleanly, omitting `:80` on the standard HTTP port. */
export function formatHttpUrl(host: string, port: number): string {
  return port === 80 ? `http://${host}` : `http://${host}:${port}`;
}

/**
 * On macOS, advertise a short Bonjour mDNS alias (e.g. `ktv.local`) via
 * `dns-sd -P` so devices on the same Wi-Fi can open `http://ktv.local`
 * without changing the Mac's own LocalHostName.
 */
export function startMdnsAlias(
  aliasHost: string,
  port: number,
  lanIp: string,
): () => void {
  if (platform() !== "darwin" || !lanIp) return () => {};
  const normalizedHost = aliasHost.endsWith(".local") ? aliasHost : `${aliasHost}.local`;
  const serviceName = normalizedHost.replace(/\.local$/i, "");
  let proc: ChildProcess | null = null;
  try {
    proc = spawn(
      "/usr/bin/dns-sd",
      ["-P", serviceName, "_http._tcp", "local", String(port), normalizedHost, lanIp],
      { stdio: "ignore", windowsHide: true },
    );
    activeMdnsAlias = normalizedHost;
    proc.on("error", () => {
      if (activeMdnsAlias === normalizedHost) activeMdnsAlias = null;
      proc = null;
    });
    proc.on("exit", () => {
      if (activeMdnsAlias === normalizedHost) activeMdnsAlias = null;
      proc = null;
    });
  } catch {
    return () => {};
  }
  return () => {
    if (activeMdnsAlias === normalizedHost) activeMdnsAlias = null;
    if (proc && !proc.killed) {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
    }
    proc = null;
  };
}

/**
 * Return the preferred Bonjour / mDNS `.local` hostname (preferring the short
 * advertised alias like `ktv.local`, falling back to the Mac's LocalHostName).
 */
export function getLocalMdnsHost(): string | null {
  if (activeMdnsAlias) return activeMdnsAlias;
  if (cachedLocalDomain !== undefined) return cachedLocalDomain;
  let host: string | null = null;
  if (platform() === "darwin") {
    try {
      const out = execSync("scutil --get LocalHostName", {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (out) host = out;
    } catch {
      /* fallback below */
    }
  }
  if (!host) {
    const raw = hostname().trim().replace(/\.local$/i, "");
    if (raw && raw.toLowerCase() !== "localhost") host = raw;
  }
  cachedLocalDomain = host ? `${host}.local` : null;
  return cachedLocalDomain;
}
