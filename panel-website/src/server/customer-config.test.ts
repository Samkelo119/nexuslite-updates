import assert from "node:assert/strict";
import test from "node:test";
import { parseCustomerServerConfiguration } from "./customer-config.js";

test("returns only valid SSH connection fields for a customer configuration", () => {
  const configuration = parseCustomerServerConfiguration("ssh", JSON.stringify({
    host: "203.0.113.12", port: 2222, username: "customer", password: "secret", privateKey: "key", sniHostname: "edge.example.test", unexpected: "not returned",
  }));
  assert.deepEqual(configuration, {
    host: "203.0.113.12", port: 2222, username: "customer", sniHostname: "edge.example.test", password: "secret", privateKey: "key",
  });
});

test("rejects malformed SSH configuration", () => {
  for (const config of [
    {},
    { host: "vpn.example.test", port: 22, username: "customer" },
    { host: "vpn.example.test", port: "22", username: "customer", password: "secret" },
    { host: "vpn.example.test", port: 65536, username: "customer", password: "secret" },
    { host: " ", port: 22, username: "customer", privateKey: "key" },
    { host: "vpn.example.test", port: 22, username: "customer", password: "secret", sniHostname: "https://edge.example.test/path" },
  ]) {
    assert.equal(parseCustomerServerConfiguration("ssh", JSON.stringify(config)), null);
  }
  assert.equal(parseCustomerServerConfiguration("ssh", "not-json"), null);
});

test("preserves VLESS outbounds validation", () => {
  assert.deepEqual(parseCustomerServerConfiguration("vless", JSON.stringify({ outbounds: [{ protocol: "vless" }] })), { outbounds: [{ protocol: "vless" }] });
  assert.equal(parseCustomerServerConfiguration("vless", JSON.stringify({ outbounds: [] })), null);
});

test("returns only valid structured VLESS proxy-target fields", () => {
  const config = {
    target: "target.example.test:443",
    uuid: "f71330f8-d439-4f88-a1ba-01d26bb25e52",
    serverName: "tls.example.test",
    proxy: "127.0.0.1:8080",
    payload: "CONNECT [host_port] HTTP/1.1[crlf]Host: target.example.test:443[crlf]User-Agent: NexusTest[crlf][crlf]",
    ignored: "not returned",
  };
  assert.deepEqual(parseCustomerServerConfiguration("vless_proxy", JSON.stringify(config)), {
    target: config.target,
    uuid: config.uuid,
    serverName: config.serverName,
    proxy: config.proxy,
    payload: config.payload,
  });
});

test("rejects unsafe or malformed VLESS proxy-target configurations", () => {
  const valid = {
    target: "target.example.test:443",
    uuid: "f71330f8-d439-4f88-a1ba-01d26bb25e52",
    serverName: "tls.example.test",
    proxy: "127.0.0.1:8080",
    payload: "CONNECT [host_port] HTTP/1.1[crlf]Host: target.example.test:443[crlf][crlf]",
  };
  for (const override of [
    { target: "target.example.test:0" },
    { target: "not-an-endpoint" },
    { proxy: "proxy.example.test:65536" },
    { uuid: "not-a-uuid" },
    { serverName: "bad/name" },
    { payload: "GET [host_port] HTTP/1.1[crlf][crlf]" },
    { payload: "CONNECT [host_port] HTTP/1.1[crlf]X-Bad: one\r\ntwo[crlf][crlf]" },
    { payload: "CONNECT [target] HTTP/1.1[crlf][crlf]" },
  ]) {
    assert.equal(parseCustomerServerConfiguration("vless_proxy", JSON.stringify({ ...valid, ...override })), null);
  }
});


test("accepts a complete Trojan WebSocket config with a chained HTTP outbound", () => {
  const configuration = {
    log: { loglevel: "warning" },
    dns: { servers: ["8.8.8.8"] },
    inbounds: [
      { listen: "0.0.0.0", port: "1080", protocol: "dokodemo-door", settings: { network: "tcp,udp", followRedirect: true }, tag: "tun-inbound" },
      { listen: "127.0.0.1", port: "10808", protocol: "socks", settings: { auth: "noauth", udp: true }, tag: "socks-inbound" },
    ],
    outbounds: [
      {
        protocol: "trojan", tag: "TROJAN", proxySettings: { tag: "http-proxy", transportLayer: true },
        settings: { servers: [{ address: "trojan.example.test", port: 443, password: "redacted" }] },
        streamSettings: { network: "ws", security: "tls", tlsSettings: { serverName: "trojan.example.test" }, wsSettings: { path: "/ws", headers: { Host: "trojan.example.test" } } },
      },
      { protocol: "http", tag: "http-proxy", settings: { servers: [{ address: "192.0.2.8", port: 8080 }], headers: { Host: "front.example.test" } } },
      { protocol: "freedom", tag: "direct" },
      { protocol: "blackhole", tag: "block" },
    ],
    routing: { domainStrategy: "AsIs", rules: [{ type: "field", inboundTag: ["tun-inbound", "socks-inbound"], outboundTag: "TROJAN" }] },
    policy: { levels: { "8": { handshake: 4, connIdle: 300 } } },
  };
  assert.deepEqual(parseCustomerServerConfiguration("v2ray/tcp", JSON.stringify(configuration)), configuration);
});

test("TLS/SNI engine config preserves the original field names and values for app delivery", () => {
  const configuration = {
    address: "tunnel.example.test", port: "443", host: "front.example.test", sni: "tls.example.test",
    insecure: true, pin: "a".repeat(64), utls: "Chrome", server: "wss://front.example.test/ws",
    token: "native-engine-token", pinnedHere: true, ipv6: false, host_headers: ["X-Route: value"],
  };
  assert.deepEqual(parseCustomerServerConfiguration("tls_sni", JSON.stringify(configuration)), configuration);
  for (const invalid of [
    { ...configuration, address: "bad/name" },
    { ...configuration, port: 70000 },
    { ...configuration, sni: "192.0.2.8" },
    { ...configuration, utls: "unsupported" },
    { ...configuration, server: "https://front.example.test/ws" },
    { ...configuration, host_headers: ["X: safe\r\nInjected: yes"] },
  ]) {
    assert.equal(parseCustomerServerConfiguration("tls_sni", JSON.stringify(invalid)), null);
  }
});
