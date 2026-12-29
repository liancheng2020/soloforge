import type { IncomingHttpHeaders } from "node:http";

export const DEFAULT_WORKBENCH_DEV_PORT = 5173;
export const DEFAULT_WORKBENCH_API_TARGET = "http://127.0.0.1:4317";

const LOOPBACK_HOSTNAMES = ["127.0.0.1", "localhost", "[::1]"] as const;

export type WorkbenchProxyRejectionCode = "invalid_host" | "invalid_origin" | "invalid_fetch_site";

export type WorkbenchProxyValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly statusCode: 403; readonly code: WorkbenchProxyRejectionCode; readonly message: string };

function singleHeader(value: string | string[] | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return null;
  return value;
}

export function validateWorkbenchProxyRequest(
  headers: Pick<IncomingHttpHeaders, "host" | "origin" | "sec-fetch-site">,
  options: { readonly port?: number } = {},
): WorkbenchProxyValidation {
  const port = options.port ?? DEFAULT_WORKBENCH_DEV_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid workbench development proxy port");
  }
  const allowedHosts = new Set(LOOPBACK_HOSTNAMES.map((hostname) => `${hostname}:${String(port)}`));
  const rawHost = singleHeader(headers.host);
  if (typeof rawHost !== "string" || !allowedHosts.has(rawHost)) {
    return { ok: false, statusCode: 403, code: "invalid_host", message: "代理只接受回环开发服务器的原始 Host。" };
  }

  const rawOrigin = singleHeader(headers.origin);
  if (rawOrigin !== undefined) {
    const expectedOrigin = `http://${rawHost}`;
    if (typeof rawOrigin !== "string" || rawOrigin !== expectedOrigin) {
      return { ok: false, statusCode: 403, code: "invalid_origin", message: "代理拒绝非本机或与实际 Host 不匹配的 Origin。" };
    }
  }

  const fetchSite = singleHeader(headers["sec-fetch-site"]);
  if (fetchSite !== undefined && (typeof fetchSite !== "string" || (fetchSite !== "same-origin" && fetchSite !== "none"))) {
    return { ok: false, statusCode: 403, code: "invalid_fetch_site", message: "代理拒绝跨站 Fetch Metadata 请求。" };
  }
  return { ok: true };
}

export function resolveWorkbenchApiTarget(raw: string | undefined): string {
  const candidate = raw ?? DEFAULT_WORKBENCH_API_TARGET;
  let parsed: URL;
  try { parsed = new URL(candidate); } catch { throw new Error("Invalid SOLOFORGE_WORKBENCH_API_TARGET URL"); }
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
  if (
    parsed.protocol !== "http:" ||
    !loopback ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.pathname !== "/" ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new Error("SOLOFORGE_WORKBENCH_API_TARGET must be a plain loopback HTTP origin");
  }
  return parsed.origin;
}
