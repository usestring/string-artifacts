/** How the server reaches an address someone gave it, such as a webhook's endpoint: what a host name resolves to, and the request. */
export type Network = {
  /** Every address `host` resolves to; none for a name that does not resolve. */
  resolve(host: string): Promise<string[]>;
  fetch(url: string, init: RequestInit): Promise<Response>;
  /**
   * Sends `url`'s request to `address`, one its name was checked to resolve to, keeping the name for the Host header,
   * TLS and the certificate, so no second lookup can answer with another address. It follows no redirect, since the
   * next address is the caller's to check. Absent where the runtime picks the address itself, as a Worker's fetch does.
   */
  fetchAt?(url: string, address: string, init: RequestInit): Promise<Response>;
};

const DNS_OVER_HTTPS = "https://cloudflare-dns.com/dns-query";
const RECORD_TYPES = { A: 1, AAAA: 28 } as const;
const LOOKUP_TIMEOUT_MS = 5000;

/** A Worker has no resolver of its own, so on Cloudflare a name is looked up with Cloudflare's DNS over HTTPS. */
export const CLOUDFLARE_NETWORK: Network = {
  async resolve(host) {
    const answers = await Promise.all(
      Object.entries(RECORD_TYPES).map(async ([name, type]) => {
        const response = await fetch(`${DNS_OVER_HTTPS}?${new URLSearchParams({ name: host, type: name })}`, {
          headers: { accept: "application/dns-json" },
          signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
        });
        if (!response.ok) throw new Error(`DNS over HTTPS answered ${response.status}`);
        const { Answer = [] } = (await response.json()) as { Answer?: { type: number; data: string }[] };
        return Answer.filter((answer) => answer.type === type).map((answer) => answer.data);
      })
    );
    return answers.flat();
  },
  fetch: (url, init) => fetch(url, init)
};

/** IPv4 blocks that are not the public internet (RFC 6890 and its updates): first address and prefix length. */
const NOT_PUBLIC_V4: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4]
];

function ipv4Number(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return null;
  return parts.reduce((number, part) => number * 256 + Number(part), 0);
}

const BLOCKS_V4 = NOT_PUBLIC_V4.map(([first, length]) => ({ first: ipv4Number(first) as number, size: 2 ** (32 - length) }));

const isPublicV4 = (number: number) => !BLOCKS_V4.some((block) => number >= block.first && number < block.first + block.size);

/** An IPv6 address as its eight 16-bit groups, one written with a dotted IPv4 tail included; null for anything else. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase().split("%")[0];
  const tail = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const number = ipv4Number(tail[2]);
    if (number === null) return null;
    text = `${tail[1]}${Math.floor(number / 65536).toString(16)}:${(number % 65536).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = halves.map((half) => (half === "" ? [] : half.split(":")));
  const missing = 8 - groups.flat().length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const all = halves.length === 1 ? groups[0] : [...groups[0], ...Array(missing).fill("0"), ...groups[1]];
  return all.every((group) => /^[0-9a-f]{1,4}$/.test(group)) ? all.map((group) => parseInt(group, 16)) : null;
}

/**
 * Only global unicast, 2000::/3, is the public internet, less the protocol, documentation and 6to4 blocks in it.
 * An address that carries an IPv4 one, mapped (::ffff:0:0/96), NAT64 (64:ff9b::/96) or 6to4 (2002::/16), is
 * as public as that address.
 */
function isPublicV6(groups: number[]): boolean {
  const carried = (high: number, low: number) => isPublicV4(high * 65536 + low);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) return carried(groups[6], groups[7]);
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) return carried(groups[6], groups[7]);
  if (groups[0] === 0x2002) return carried(groups[1], groups[2]);
  if ((groups[0] & 0xe000) !== 0x2000) return false;
  if (groups[0] === 0x2001 && (groups[1] < 0x200 || groups[1] === 0xdb8)) return false;
  return !(groups[0] === 0x3fff && groups[1] < 0x1000);
}

/** Whether `address`, IPv4 or IPv6, is on the public internet: never loopback, private, link-local, metadata or reserved. */
export function isPublicAddress(address: string): boolean {
  const v4 = ipv4Number(address);
  if (v4 !== null) return isPublicV4(v4);
  const v6 = ipv6Groups(address.replace(/^\[|\]$/g, ""));
  return v6 !== null && isPublicV6(v6);
}

const isAddress = (host: string) => ipv4Number(host) !== null || host.includes(":");

export const MAX_URL = 2000;

/** Why a request to `value`, such as a webhook's endpoint, may not be sent, before anything is looked up; null when it may. */
export function urlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "url must be an https address";
  }
  if (url.protocol !== "https:") return "url must be an https address";
  if (value.length > MAX_URL) return `url must be at most ${MAX_URL} characters`;
  if (url.username || url.password) return "url must not hold a user name or password";
  if (url.hash) return "url must not have a fragment";
  return null;
}

/** One message whatever the reason, so whether an internal name exists is no answer anyone gets. */
export const NOT_PUBLIC = "url's host must resolve to public internet addresses only";

/** Where a request may be sent: the addresses its host stands for, every one checked; or why it may not be. */
export type Endpoint = { addresses: string[]; refusal: null } | { addresses: null; refusal: string };

/**
 * Checks a request to `value` before it is sent: its host, or every address its name resolves to, must be on the
 * public internet, and a name that does not resolve, or cannot be looked up now, is refused too. The addresses it
 * checked come back, so the request goes to one of them (`fetchChecked`) and not to what a second lookup answers.
 */
export async function checkEndpoint(network: Network, value: string): Promise<Endpoint> {
  const problem = urlProblem(value);
  if (problem) return { addresses: null, refusal: problem };
  const addresses = await publicAddresses(network, new URL(value).hostname);
  return addresses ? { addresses, refusal: null } : { addresses: null, refusal: NOT_PUBLIC };
}

/** Why a request to `value` must not be sent, as `checkEndpoint` decides it, or null when it may. */
export async function endpointRefusal(network: Network, value: string): Promise<string | null> {
  return (await checkEndpoint(network, value)).refusal;
}

/**
 * Sends `url`'s request to one of `addresses`, which its name was checked to resolve to, where the network can send to
 * a given address, IPv4 first. A network that picks the address itself, as a Worker's does, sends it by name.
 *
 * Only a request that may arrive twice goes on to the next address when one fails, so that a server with no IPv6 route
 * still reaches a name that has both: a GET or a HEAD, or one the caller says may repeat. An address can fail after it
 * took the request, and a POST sent on again could charge, delete or send twice. A streamed body is never sent again,
 * since part of it may have left before the failure and the rest would arrive as a whole request.
 */
export async function fetchChecked(network: Network, url: string, addresses: string[], init: RequestInit, options: { repeatable?: boolean } = {}): Promise<Response> {
  const fetchAt = network.fetchAt?.bind(network);
  if (!fetchAt) return network.fetch(url, init);
  const ordered = [...addresses].sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
  const method = (init.method ?? "GET").toUpperCase();
  const repeatable = (options.repeatable || method === "GET" || method === "HEAD") && !(init.body instanceof ReadableStream);
  const tried = repeatable ? ordered : ordered.slice(0, 1);
  let failed: unknown = new Error("no address to send to");
  for (const address of tried) {
    try {
      return await fetchAt(url, address, init);
    } catch (error) {
      if (init.signal?.aborted) throw error;
      failed = error;
    }
  }
  throw failed;
}

/**
 * The addresses a URL's `host` stands for, when every one is on the public internet: the host itself when it is an
 * address. Null otherwise, a name that does not resolve or cannot be looked up now included.
 */
export async function publicAddresses(network: Network, host: string): Promise<string[] | null> {
  const bare = host.replace(/^\[|\]$/g, "");
  const addresses = isAddress(bare) ? [bare] : await network.resolve(bare).catch(() => []);
  return addresses.length > 0 && addresses.every(isPublicAddress) ? addresses : null;
}
