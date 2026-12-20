const API_ORIGIN = "https://vpncontrol-rvkz5jef.manus.space";

export default async (request) => {
  const publicUrl = new URL(request.url);
  const upstreamUrl = new URL(publicUrl.pathname + publicUrl.search, API_ORIGIN);
  const headers = new Headers(request.headers);

  // Never trust client-supplied forwarding metadata. Recreate it from the
  // public URL Netlify received so the API's same-origin check sees the site.
  for (const name of ["host", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port"]) {
    headers.delete(name);
  }
  headers.set("x-forwarded-host", publicUrl.host);
  headers.set("x-forwarded-proto", publicUrl.protocol.slice(0, -1));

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
