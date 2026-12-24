import { config } from "./config.js";

/**
 * Forward a verified request to the Jiuku query backend.
 *
 * The gateway is a reverse proxy in front of Jiuku: the caller never sees
 * the upstream address. When deployed on the cloud server, UPSTREAM_URL
 * points at the Tailscale IP of the office machine running Jiuku; when
 * running locally it points at 127.0.0.1.
 */
export async function forwardToUpstream(
  path: string,
  method: string,
  body: ArrayBuffer | undefined,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const url = `${config.upstreamUrl.replace(/\/$/, "")}${path}`;

  const headers: Record<string, string> = {
    "x-gateway": "jiuku-x402-gateway",
    ...extraHeaders,
  };
  if (body !== undefined && body.byteLength > 0) {
    headers["Content-Type"] = "application/json";
  }

  const upstreamResponse = await fetch(url, {
    method,
    headers,
    body: body !== undefined && body.byteLength > 0 ? body : undefined,
    signal: AbortSignal.timeout(config.upstreamTimeoutMs),
  });

  // Rebuild the response so the Node fetch body is not double-consumed.
  const payload = await upstreamResponse.arrayBuffer();
  const outHeaders = new Headers();
  for (const [key, value] of upstreamResponse.headers.entries()) {
    if (["transfer-encoding", "content-encoding", "content-length"].includes(
      key.toLowerCase(),
    )) {
      continue;
    }
    outHeaders.set(key, value);
  }
  return new Response(payload, {
    status: upstreamResponse.status,
    headers: outHeaders,
  });
}
