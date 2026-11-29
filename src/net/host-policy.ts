import { isIP } from 'node:net'

/**
 * Hosts a dependency install may reach. These are package registries only: the proxy never
 * forwards to GitHub, to arbitrary HTTP(S), or to the general internet.
 */
export const DEFAULT_DEPENDENCY_ALLOW_HOSTS: readonly string[] = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
]

const MAX_HOST_LENGTH = 253
const MAX_LABEL_LENGTH = 63
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/

/**
 * Accepts only a lowercase DNS name. Rejects schemes, ports, paths, userinfo, wildcards,
 * bracketed IPv6 literals, trailing dots and punycode labels so an allowlist entry can never
 * widen matching through an alternate spelling.
 */
export function normalizeDependencyHost(entry: string): string {
  const host = entry.trim().toLowerCase()
  if (!host) throw new Error('A dependency allowlist entry is empty.')
  if (host.length > MAX_HOST_LENGTH) {
    throw new Error(`Dependency allowlist entry "${host}" exceeds ${MAX_HOST_LENGTH} characters.`)
  }
  if (isIP(host) !== 0) {
    throw new Error(`Dependency allowlist entry "${host}" must be a DNS name, not an IP address.`)
  }
  if (host.startsWith('.') || host.endsWith('.')) {
    throw new Error(`Dependency allowlist entry "${host}" must not start or end with a dot.`)
  }
  const labels = host.split('.')
  if (labels.length < 2) {
    throw new Error(`Dependency allowlist entry "${host}" must be a fully qualified DNS name.`)
  }
  for (const label of labels) {
    if (label.length > MAX_LABEL_LENGTH || !HOST_LABEL.test(label)) {
      throw new Error(
        `Dependency allowlist entry "${host}" must be a lowercase DNS name without a scheme, port, path, wildcard or Unicode characters.`,
      )
    }
    if (label.startsWith('xn--')) {
      throw new Error(`Dependency allowlist entry "${host}" must not use punycode (xn--) labels.`)
    }
  }
  return host
}

/**
 * `DEPENDENCY_ALLOW_HOSTS` parser. An unset variable keeps the default registry list; an
 * explicitly empty value disables the dependency network entirely.
 */
export function parseDependencyAllowHosts(
  raw: string | undefined,
  fallback: readonly string[] = DEFAULT_DEPENDENCY_ALLOW_HOSTS,
): string[] {
  if (raw === undefined) return fallback.map((host) => normalizeDependencyHost(host))
  const hosts: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const host = normalizeDependencyHost(trimmed)
    if (seen.has(host)) continue
    seen.add(host)
    hosts.push(host)
  }
  return hosts
}

/**
 * Exact allowlist match, or a subdomain match on a label boundary. A naive string suffix would
 * accept "registry.npmjs.org.example" and is therefore never used.
 */
export function isListedDependencyHost(host: string, allowHosts: readonly string[]): boolean {
  let normalized: string
  try {
    normalized = normalizeDependencyHost(host)
  } catch {
    return false
  }
  for (const entry of allowHosts) {
    if (normalized === entry) return true
    if (normalized.endsWith(`.${entry}`)) return true
  }
  return false
}

const BLOCKED_IPV4: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], // 0.0.0.0/8 "this network"
  [0x0a000000, 8], // 10.0.0.0/8 private
  [0x64400000, 10], // 100.64.0.0/10 carrier-grade NAT
  [0x7f000000, 8], // 127.0.0.0/8 loopback
  [0xa9fe0000, 16], // 169.254.0.0/16 link-local and cloud metadata
  [0xac100000, 12], // 172.16.0.0/12 private
  [0xc0a80000, 16], // 192.168.0.0/16 private
  [0xc0000000, 24], // 192.0.0.0/24 IETF protocol assignments
  [0xc0000200, 24], // 192.0.2.0/24 TEST-NET-1
  [0xc6120000, 15], // 198.18.0.0/15 benchmarking
  [0xc6336400, 24], // 198.51.100.0/24 TEST-NET-2
  [0xcb007100, 24], // 203.0.113.0/24 TEST-NET-3
  [0xe0000000, 4], // 224.0.0.0/4 multicast
  [0xf0000000, 4], // 240.0.0.0/4 reserved
  [0xffffffff, 32], // 255.255.255.255/32 limited broadcast
]

function parseIpv4(address: string): number {
  let value = 0
  for (const part of address.split('.')) value = ((value << 8) | Number(part)) >>> 0
  return value
}

function inIpv4Range(value: number, base: number, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return (value & mask) === (base & mask)
}

function isBlockedIpv4(value: number): boolean {
  return BLOCKED_IPV4.some(([base, bits]) => inIpv4Range(value, base, bits))
}

function parseIpv6(address: string): number[] | null {
  let text = address
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  if (text.includes('%')) return null
  const halves = text.split('::')
  if (halves.length > 2) return null

  const parseGroups = (part: string): number[] | null => {
    if (!part) return []
    const groups = part.split(':')
    const out: number[] = []
    for (let index = 0; index < groups.length; index++) {
      const group = groups[index]
      if (index === groups.length - 1 && group.includes('.')) {
        const octets = group.split('.')
        if (octets.length !== 4) return null
        const bytes = octets.map((octet) => (/^\d{1,3}$/.test(octet) ? Number(octet) : Number.NaN))
        if (bytes.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) return null
        out.push((bytes[0] << 8) | bytes[1], (bytes[2] << 8) | bytes[3])
        continue
      }
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null
      out.push(Number.parseInt(group, 16))
    }
    return out
  }

  if (halves.length === 1) {
    const groups = parseGroups(halves[0])
    return groups && groups.length === 8 ? groups : null
  }
  const left = parseGroups(halves[0])
  const right = parseGroups(halves[1])
  if (!left || !right) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function ipv4FromGroups(high: number, low: number): number {
  return (((high << 16) | low) >>> 0)
}

function isBlockedIpv6(groups: number[]): boolean {
  if (groups.length !== 8) return true
  const zeros = (from: number, to: number): boolean => groups.slice(from, to).every((group) => group === 0)

  if (zeros(0, 8)) return true // :: unspecified
  if (zeros(0, 7) && groups[7] === 1) return true // ::1 loopback
  if (zeros(0, 5) && groups[5] === 0xffff) return isBlockedIpv4(ipv4FromGroups(groups[6], groups[7])) // ::ffff:0:0/96
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && zeros(2, 6)) {
    return isBlockedIpv4(ipv4FromGroups(groups[6], groups[7])) // 64:ff9b::/96 NAT64
  }
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 1) return true // 64:ff9b:1::/48 local NAT64
  if (zeros(0, 6)) return true // deprecated IPv4-compatible ::/96
  if ((groups[0] & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((groups[0] & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  if ((groups[0] & 0xffc0) === 0xfec0) return true // fec0::/10 deprecated site-local
  if ((groups[0] & 0xff00) === 0xff00) return true // ff00::/8 multicast
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true // 2001:db8::/32 documentation
  if (groups[0] === 0x2001 && groups[1] === 0x0000) return true // 2001::/32 Teredo
  if (groups[0] === 0x0100 && zeros(1, 4)) return true // 100::/64 discard-only
  return false
}

/**
 * True for any address that must never be an egress target: loopback, private, link-local,
 * CGNAT, unique-local, multicast, reserved, documentation and tunnel ranges. Unparsable input
 * fails closed.
 */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return isBlockedIpv4(parseIpv4(address))
  if (family === 6) {
    const groups = parseIpv6(address)
    return groups === null ? true : isBlockedIpv6(groups)
  }
  return true
}
