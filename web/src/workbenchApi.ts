export class ApiRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) {
    super(message);
  }
}

export async function apiRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    let message = "请求失败";
    let code: string | null = null;
    if (typeof payload === "object" && payload !== null && "error" in payload) {
      const detail = Reflect.get(payload, "error");
      if (typeof detail === "object" && detail !== null) {
        const rawMessage = Reflect.get(detail, "message");
        const rawCode = Reflect.get(detail, "code");
        if (typeof rawMessage === "string" && rawMessage.length > 0) message = rawMessage;
        if (typeof rawCode === "string") code = rawCode;
      }
    }
    throw new ApiRequestError(message, response.status, code);
  }
  return payload as T;
}
