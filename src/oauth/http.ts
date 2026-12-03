import { jsonResponse } from "../api";

/** RFC 6749 §5.1: a token response is never cached, by HTTP/1.0 caches either. */
export function tokenJSON(body: unknown, status = 200): Response {
  const response = jsonResponse(body, status);
  response.headers.set("pragma", "no-cache");
  return response;
}

export const oauthError = (error: string, description: string, status = 400) => tokenJSON({ error, error_description: description }, status);

/** Form-encoded, as RFC 6749 has it, or a JSON object, which some clients send instead. */
export async function readParams(request: Request): Promise<URLSearchParams | null> {
  const text = await request.text();
  if (!(request.headers.get("content-type") ?? "").includes("json")) return new URLSearchParams(text);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(body)) if (typeof value === "string") params.set(name, value);
  return params;
}

/** The parameter a request gives more than once, which RFC 6749 §3.1 refuses; null when there is none. */
export function repeatedParam(params: URLSearchParams): string | null {
  for (const name of new Set(params.keys())) if (params.getAll(name).length > 1) return name;
  return null;
}

/** A public client names itself in the body, or as the user of HTTP Basic: this server issues no secrets to check. */
export function clientIDOf(request: Request, params: URLSearchParams): string | null {
  const named = params.get("client_id");
  if (named) return named;
  const basic = request.headers.get("authorization")?.match(/^Basic\s+(\S+)$/i)?.[1];
  if (!basic) return null;
  try {
    return decodeURIComponent(atob(basic).split(":")[0]) || null;
  } catch {
    return null;
  }
}
