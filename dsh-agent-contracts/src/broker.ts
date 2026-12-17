// NATS_URL accepts either one seed or a comma-separated list. Credentials
// travel separately so a configuration error never logs a token or a URL.
export function brokerOptions(addresses: string, token: string) {
  const servers = addresses.split(",").map(value => value.trim());
  const schemes = new Set<string>();
  for (const address of servers) {
    const url = URL.parse(address);
    if (!url || !["nats:", "tls:"].includes(url.protocol) || !url.hostname ||
        url.username || url.password || url.search || url.hash ||
        (url.pathname && url.pathname !== "/") || /[\s@?#]/.test(address)) {
      throw new Error("Invalid NATS seed address");
    }
    schemes.add(url.protocol);
  }
  if (schemes.size !== 1) throw new Error("NATS seeds must use the same transport");
  return { servers: [...new Set(servers)], token, timeout: 3000, maxReconnectAttempts: -1,
    ...(schemes.has("tls:") ? { tls: {} } : {}) };
}
