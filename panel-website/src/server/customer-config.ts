import { isIP } from "node:net";

export type CustomerServerProtocol = "vless" | "v2ray/tcp" | "vless_proxy" | "ssh" | "tls_sni";

function validHostPort(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const raw = value.trim();
  const bracketed = /^\[([0-9a-f:.]+)]:(\d{1,5})$/i.exec(raw);
  let host = "";
  let portText = "";
  if (bracketed) {
    host = bracketed[1];
    portText = bracketed[2];
    if (isIP(host) !== 6) return false;
  } else {
    const match = /^([^\s:/\[\]]+):(\d{1,5})$/.exec(raw);
    if (!match) return false;
    host = match[1];
    portText = match[2];
    if (host.length > 253 || host.startsWith(".") || host.endsWith(".")) return false;
  }
  const port = Number(portText);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function validConnectPayload(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 10_000) return false;
  const template = value.replace(/\r\n/g, "[crlf]");
  if (/[\r\n]/.test(template)) return false;
  const lines = template.split("[crlf]");
  if (lines.length < 4 || !/^CONNECT\s+\[host_port\]\s+HTTP\/1\.[01]$/i.test(lines[0])) return false;
  if (lines.at(-1) !== "" || lines.at(-2) !== "") return false;
  const headerName = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
  return lines.slice(1, -2).every((line) => {
    const separator = line.indexOf(":");
    if (separator <= 0 || !headerName.test(line.slice(0, separator))) return false;
    return /^[\x20-\x7e\t]*$/.test(line.slice(separator + 1));
  });
}

function validHostname(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const host = value.trim();
  if (!host || host.length > 253 || /[\s/:\[\]]/.test(host)) return false;
  if (isIP(host) !== 0) return true;
  return host.split(".").every((label) => label.length > 0 && label.length <= 63 &&
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label));
}

function validWebsocketUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "ws:" || url.protocol === "wss:") && validHostname(url.hostname) &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function validPlainText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(value);
}

/** Parses a decrypted server configuration into the safe payload supported by its protocol. */
export function parseCustomerServerConfiguration(protocol: string, serialized: string): unknown | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized) as unknown;
  } catch {
    return null;
  }

  if (protocol === "vless") {
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { outbounds?: unknown }).outbounds) || (parsed as { outbounds: unknown[] }).outbounds.length === 0) {
      return null;
    }
    return parsed;
  }

  if (protocol === "v2ray/tcp") {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        !Array.isArray((parsed as { outbounds?: unknown }).outbounds) ||
        (parsed as { outbounds: unknown[] }).outbounds.length === 0) return null;
    return parsed;
  }

  if (protocol === "vless_proxy") {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const config = parsed as Record<string, unknown>;
    const uuid = typeof config.uuid === "string" ? config.uuid.trim() : "";
    const serverName = typeof config.serverName === "string" ? config.serverName.trim() : "";
    if (!validHostPort(config.target) || !validHostPort(config.proxy) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid) ||
        serverName.length > 253 || !/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(serverName) ||
        !validConnectPayload(config.payload)) return null;
    return {
      target: config.target.trim(),
      uuid,
      serverName,
      proxy: config.proxy.trim(),
      payload: config.payload,
    };
  }

  if (protocol === "ssh") {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const config = parsed as Record<string, unknown>;
    const sniHostname = config.sniHostname === undefined ? "" : typeof config.sniHostname === "string" ? config.sniHostname.trim() : null;
    if (typeof config.host !== "string" || isIP(config.host.trim()) === 0 ||
        typeof config.port !== "number" || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
        typeof config.username !== "string" || !config.username.trim() || sniHostname === null ||
        (sniHostname !== "" && (isIP(sniHostname) !== 0 || !/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(sniHostname)))) return null;
    const password = typeof config.password === "string" && config.password.length > 0 ? config.password : undefined;
    const privateKey = typeof config.privateKey === "string" && config.privateKey.trim().length > 0 ? config.privateKey : undefined;
    if (password === undefined && privateKey === undefined) return null;
    return {
      host: config.host,
      port: config.port,
      username: config.username,
      ...(sniHostname ? { sniHostname } : {}),
      ...(password !== undefined ? { password } : {}),
      ...(privateKey !== undefined ? { privateKey } : {}),
    };
  }

  if (protocol === "tls_sni") {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const config = parsed as Record<string, unknown>;
    const port = typeof config.port === "number" ? config.port
      : typeof config.port === "string" && /^\d{1,5}$/.test(config.port.trim()) ? Number(config.port) : NaN;
    const sni = typeof config.sni === "string" ? config.sni.trim() : "";
    const host = config.host === undefined ? "" : config.host;
    const server = config.server === undefined ? "" : config.server;
    const utls = config.utls === undefined ? "" : config.utls;
    const pin = config.pin === undefined ? "" : config.pin;
    const token = config.token === undefined ? "" : config.token;
    const allowedUtls = new Set(["", "Android", "Random", "None (WS)", "Chrome", "Firefox", "Edge", "iOS"]);
    const headers = config.host_headers === undefined ? [] : config.host_headers;
    if (!validHostname(config.address) || !Number.isInteger(port) || port < 1 || port > 65535 ||
        !validHostname(sni) || isIP(sni) !== 0 ||
        !validPlainText(host, 253) || (host !== "" && !/^[\x20-\x7e]+$/.test(host)) ||
        (config.insecure !== undefined && typeof config.insecure !== "boolean") ||
        !validPlainText(pin, 128) || (pin !== "" && !/^[0-9a-f]{64}$/i.test(pin)) ||
        !validPlainText(utls, 32) || !allowedUtls.has(utls) ||
        !validPlainText(server, 2048) || (server !== "" && !validWebsocketUrl(server)) ||
        typeof token !== "string" || token.length > 8192 || /[\u0000-\u001f\u007f]/.test(token) ||
        (config.pinnedHere !== undefined && typeof config.pinnedHere !== "boolean") ||
        (config.ipv6 !== undefined && typeof config.ipv6 !== "boolean") ||
        !Array.isArray(headers) || headers.length > 64 ||
        !headers.every((header) => validPlainText(header, 1024) && /^[\x20-\x7e]*$/.test(header))) return null;
    return config;
  }

  return null;
}
