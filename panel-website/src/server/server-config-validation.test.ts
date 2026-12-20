import assert from "node:assert/strict";
import test from "node:test";
import { serverConfigurationError } from "./server-config-validation.js";

const validUuid = "f71330f8-d439-4f88-a1ba-01d26bb25e52";

test("VLESS server edits accept valid JSON and reject malformed JSON", () => {
  assert.equal(serverConfigurationError("vless", JSON.stringify({ outbounds: [{ protocol: "vless" }] })), null);
  assert.equal(serverConfigurationError("vless", "{"), "invalid_server_configuration_json");
  assert.equal(serverConfigurationError("vless", JSON.stringify({ outbounds: [] })), "invalid_vless_configuration");
});

test("proxy-target server edits validate the exact configuration accepted by customer installs", () => {
  const valid = { target: "eurocamp.example:443", uuid: validUuid, serverName: "front.example.net", proxy: "102.132.104.41:8080", payload: "CONNECT [host_port] HTTP/1.1[crlf]Host: m.ring.md:443[crlf]User-Agent: FBAV/0.0.0[crlf]X-IORG-BSID: @mrdiehard[crlf][crlf]" };
  assert.equal(serverConfigurationError("vless_proxy", JSON.stringify(valid)), null);
  assert.equal(serverConfigurationError("vless_proxy", JSON.stringify({ ...valid, proxy: "proxy.example:70000" })), "invalid_vless_proxy_configuration");
  assert.equal(serverConfigurationError("vless_proxy", JSON.stringify({ ...valid, uuid: "invalid" })), "invalid_vless_proxy_configuration");
  assert.equal(serverConfigurationError("vless_proxy", JSON.stringify({ ...valid, payload: "GET / HTTP/1.1" })), "invalid_vless_proxy_configuration");
});

test("SSH server edits retain SNI validation and require authentication", () => {
  const valid = { host: "203.0.113.10", port: 443, username: "user", password: "secret", sniHostname: "front.example.net" };
  assert.equal(serverConfigurationError("ssh", JSON.stringify(valid)), null);
  assert.equal(serverConfigurationError("ssh", JSON.stringify({ ...valid, sniHostname: "bad/name" })), "invalid_ssh_configuration");
  assert.equal(serverConfigurationError("ssh", JSON.stringify({ host: valid.host, port: valid.port, username: valid.username })), "invalid_ssh_configuration");
});

test("supplied TLS/SNI engine configs validate and preserve native config fields", () => {
  const valid = {
    address: "tunnel.example.test", port: "443", host: "front.example.test", sni: "tls.example.test",
    insecure: false, pin: "", utls: "Chrome", server: "wss://front.example.test/ws", token: "session-token",
    pinnedHere: false, ipv6: false, host_headers: ["X-Route: value"],
  };
  assert.equal(serverConfigurationError("tls_sni", JSON.stringify(valid)), null);
  assert.equal(serverConfigurationError("tls_sni", JSON.stringify({ ...valid, port: "70000" })), "invalid_tls_sni_configuration");
  assert.equal(serverConfigurationError("tls_sni", JSON.stringify({ ...valid, sni: "bad/name" })), "invalid_tls_sni_configuration");
  assert.equal(serverConfigurationError("tls_sni", JSON.stringify({ ...valid, server: "https://front.example.test/ws" })), "invalid_tls_sni_configuration");
  assert.equal(serverConfigurationError("tls_sni", JSON.stringify({ ...valid, host_headers: ["X: ok\r\nInjected: yes"] })), "invalid_tls_sni_configuration");
});

test("unsupported server protocols cannot be edited", () => {
  assert.equal(serverConfigurationError("unknown", "{}"), "unsupported_server_protocol");
});
