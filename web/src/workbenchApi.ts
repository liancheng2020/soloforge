import { normalizeWorkbenchResponse, validWorkbenchResponse } from "./workbenchResponses.js";

export class ApiRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) {
    super(message);
  }
}

// A valid but unrelated task must not retire the original draft's key.
async function matchesSubmission(url: string, init: RequestInit, payload: unknown): Promise<boolean> {
  const target = new URL(url, "http://localhost");
  if (target.pathname !== "/api/tasks") return true;
  const key = target.searchParams.get("idempotencyKey") ?? new Headers(init.headers).get("Idempotency-Key");
  if (key === null) return true;
  if (!payload || typeof payload !== "object" || !("task" in payload)) return false;
  const task = payload.task;
  if (!task || typeof task !== "object" || !("taskId" in task)) return false;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key.trim())));
  const hash = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  if (task.taskId !== "task-v03b1-" + hash.slice(0, 24) || !("binding" in task)) return false;
  const binding = task.binding;
  if (!binding || typeof binding !== "object" || !("idempotency" in binding)) return false;
  const index = binding.idempotency;
  return !!index && typeof index === "object" && "keyHash" in index && index.keyHash === hash;
}

export async function apiRequest<T>(url: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<T> {
  const method = init.method?.toUpperCase() ?? "GET";
  const controller = new AbortController();
  const abort = () => controller.abort();
  init.signal?.addEventListener("abort", abort, { once: true });
  if (init.signal?.aborted) abort();
  const timer = setTimeout(() => controller.abort(new DOMException("请求超时", "TimeoutError")), timeoutMs);
  const writeWarning = method === "GET" ? "" : " 操作结果未知，请先刷新核实。";
  try {
    const response = await fetch(url, {
      credentials: "same-origin", ...init, signal: controller.signal,
      headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
    });
    const raw = await response.text();
    let payload: unknown;
    try { payload = JSON.parse(raw); }
    catch { throw new ApiRequestError("服务返回了无效 JSON。" + writeWarning, 502, "invalid_response"); }
    if (!response.ok) {
      const detail = payload && typeof payload === "object" && "error" in payload ? payload.error : null;
      if (!detail || typeof detail !== "object" || !("message" in detail) || typeof detail.message !== "string" ||
          !("code" in detail) || typeof detail.code !== "string") {
        throw new ApiRequestError("错误响应不完整。" + writeWarning, 502, "invalid_response");
      }
      throw new ApiRequestError(detail.message, response.status, detail.code);
    }
    if (!validWorkbenchResponse(url, method, payload) || !(await matchesSubmission(url, init, payload))) {
      const message = url.startsWith("/api/tasks") ? "任务响应不完整，无法确认结果。" : "工作台响应不完整。";
      throw new ApiRequestError(message + writeWarning, 502, "invalid_response");
    }
    controller.signal.throwIfAborted();
    return normalizeWorkbenchResponse(url, method, payload) as T;
  } catch (error) {
    if (controller.signal.reason?.name === "TimeoutError") {
      throw new ApiRequestError("请求超时。" + writeWarning, 504, "request_timeout");
    }
    if (controller.signal.aborted) throw controller.signal.reason;
    if (error instanceof ApiRequestError) throw error;
    throw new ApiRequestError("本地工作台连接中断。" + writeWarning, 503, "network_error");
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", abort);
  }
}
