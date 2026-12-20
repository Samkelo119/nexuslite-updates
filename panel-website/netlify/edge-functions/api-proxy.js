const API_ORIGIN = "https://vpncontrol-rvkz5jef.manus.space";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export default async (request) => {
  const publicUrl = new URL(request.url);
  const browserOrigin = request.headers.get("origin");

  // Netlify's proxy to the existing Manus API does not preserve the public host.
  // Enforce the browser's real same-origin boundary here before translating the
  // Origin for the upstream API's own same-origin middleware.
  if (
    (browserOrigin !== null && browserOrigin !== publicUrl.origin) ||
    (!SAFE_METHODS.has(request.method) && browserOrigin !== publicUrl.origin)
  ) {
    return Response.json({ error: "same_origin_request_required" }, {
      status: 403,
      headers: { "cache-control": "no-store" },
    });
  }

  const upstreamUrl = new URL(publicUrl.pathname + publicUrl.search, API_ORIGIN);
  const headers = new Headers(request.headers);

  // Do not let client-supplied forwarding headers influence the API's origin
  // calculation. The API sees its own HTTPS host and matching Origin instead.
  for (const name of [
    "host",
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-port",
    "x-forwarded-proto",
  ]) {
    headers.delete(name);
  }
  headers.set("origin", API_ORIGIN);

  const init = {
    method: request.method,
    headers,
    redirect: "manual",
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
  }

  try {
    const upstream = await fetch(upstreamUrl, init);
    const responseHeaders = new Headers(upstream.headers);
    responseHeaders.set("cache-control", "no-store");
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  } catch {
    return Response.json({ error: "api_unavailable" }, {
      status: 502,
      headers: { "cache-control": "no-store" },
    });
  }
};
