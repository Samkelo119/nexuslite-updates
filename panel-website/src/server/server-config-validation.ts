import { parseCustomerServerConfiguration } from "./customer-config.js";

/** Returns a stable API error code when invalid; validation never echoes server secrets. */
export function serverConfigurationError(protocol: string, raw: string): string | null {
  try {
    JSON.parse(raw);
  } catch {
    return "invalid_server_configuration_json";
  }

  if (protocol !== "vless" && protocol !== "v2ray/tcp" && protocol !== "vless_proxy" && protocol !== "ssh" && protocol !== "tls_sni") {
    return "unsupported_server_protocol";
  }
  if (parseCustomerServerConfiguration(protocol, raw) !== null) return null;
  return protocol === "vless" ? "invalid_vless_configuration"
    : protocol === "v2ray/tcp" ? "invalid_v2ray_tcp_configuration"
    : protocol === "vless_proxy" ? "invalid_vless_proxy_configuration"
      : protocol === "ssh" ? "invalid_ssh_configuration"
        : "invalid_tls_sni_configuration";
}
