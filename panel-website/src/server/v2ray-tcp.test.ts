import assert from "node:assert/strict";
import test from "node:test";
import { parseCustomerServerConfiguration } from "./customer-config.js";
import { serverConfigurationError } from "./server-config-validation.js";

const trojanViaHttpProxy = {
  log: { loglevel: "warning" },
  dns: { servers: ["8.8.8.8"] },
  inbounds: [
    { listen: "0.0.0.0", port: "1080", protocol: "dokodemo-door", settings: { network: "tcp,udp", followRedirect: true }, tag: "tun-inbound" },
    { listen: "127.0.0.1", port: "10808", protocol: "socks", settings: { auth: "noauth", udp: true }, tag: "socks-inbound" },
  ],
  outbounds: [
    {
      mux: { enabled: false },
      protocol: "trojan",
      proxySettings: { tag: "http-proxy", transportLayer: true },
      settings: { servers: [{ address: "trojan.example.test", level: 8, password: "test-only", port: 443 }] },
      streamSettings: {
        network: "ws",
        security: "tls",
        tlsSettings: { allowInsecure: true, serverName: "trojan.example.test" },
        wsSettings: { path: "/ws", headers: { Host: "trojan.example.test" } },
      },
      tag: "TROJAN",
    },
    {
      domainStrategy: "AsIs",
      protocol: "http",
      settings: {
        servers: [{ address: "192.0.2.8", port: 8080 }],
        headers: {
          Host: "front.example.test:2025",
          "Proxy-Connection": "keep-alive",
          "User-Agent": "Nexus test client",
          "X-iorg-bsid": "test",
        },
      },
      tag: "http-proxy",
    },
    { protocol: "freedom", tag: "direct" },
    { protocol: "blackhole", tag: "block" },
  ],
  routing: {
    domainStrategy: "AsIs",
    rules: [
      { type: "field", protocol: ["dns"], outboundTag: "direct" },
      { type: "field", inboundTag: ["tun-inbound", "socks-inbound"], outboundTag: "TROJAN" },
    ],
  },
  policy: { levels: { "8": { connIdle: 300, downlinkOnly: 1, handshake: 4, uplinkOnly: 1 } } },
};

test("V2RAY/TCP preserves complete Trojan WebSocket/TLS JSON and its chained HTTP outbound", () => {
  assert.deepEqual(
    parseCustomerServerConfiguration("v2ray/tcp", JSON.stringify(trojanViaHttpProxy)),
    trojanViaHttpProxy,
  );
});

test("V2RAY/TCP rejects malformed JSON, non-object roots, and empty outbounds", () => {
  assert.equal(parseCustomerServerConfiguration("v2ray/tcp", "not-json"), null);
  assert.equal(parseCustomerServerConfiguration("v2ray/tcp", "[]"), null);
  assert.equal(parseCustomerServerConfiguration("v2ray/tcp", JSON.stringify({ outbounds: [] })), null);
});

test("V2RAY/TCP server validation accepts complete outbounds JSON and rejects invalid roots", () => {
  assert.equal(serverConfigurationError("v2ray/tcp", JSON.stringify(trojanViaHttpProxy)), null);
  assert.equal(serverConfigurationError("v2ray/tcp", JSON.stringify({ outbounds: [] })), "invalid_v2ray_tcp_configuration");
  assert.equal(serverConfigurationError("v2ray/tcp", "{"), "invalid_server_configuration_json");
});
