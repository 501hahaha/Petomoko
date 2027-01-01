import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";

export class ProjectInputError extends Error {
  constructor(public readonly status: "invalid" | "unavailable", message: string) { super(message); }
}

/** Reads one opened regular file within a hard byte bound, including concurrent growth. */
export function readProjectFile(filePath: string, limit = 1024 * 1024): Buffer {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(filePath, "r");
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > limit) throw new ProjectInputError("invalid", "文件不是普通文件或超过读取上限。");
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= limit) {
      const chunk = Buffer.allocUnsafe(Math.min(32 * 1024, limit + 1 - total));
      const count = readSync(descriptor, chunk, 0, chunk.length, null);
      if (!count) return Buffer.concat(chunks, total);
      total += count;
      if (total > limit) throw new ProjectInputError("invalid", "文件在读取中超过大小限制，请重新选择。");
      chunks.push(chunk.subarray(0, count));
    }
    throw new ProjectInputError("invalid", "文件超过读取上限。");
  } catch (error) {
    if (error instanceof ProjectInputError) throw error;
    throw new ProjectInputError("unavailable", "文件不可读取，请重试。");
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
}

const SECRET = /(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|bearer\s+\S+|(?:api[_-]?key|password|secret|token)\s*[:=]\s*\S+)/i;
const PRIVATE_PATH = /(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\|\/(?:Users|home|private|var|tmp|mnt)\/)/i;

export function text(value: unknown, label: string, max = 320, empty = true): string {
  if (typeof value !== "string" || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new ProjectInputError("invalid", `${label}格式不正确。`);
  const result = value.replace(/[\r\n\t]+/g, " ").trim();
  if ((!empty && !result) || SECRET.test(result) || PRIVATE_PATH.test(result)) throw new ProjectInputError("invalid", `${label}不能为空或包含敏感信息、完整本地路径。`);
  return result;
}

export function id(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(value) || SECRET.test(value)) throw new ProjectInputError("invalid", "记录标识格式不正确。");
  return value;
}

export function list(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length > limit) throw new ProjectInputError("invalid", "数据列表超过限制或格式不正确。");
  return value;
}

export function timestamp(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) throw new ProjectInputError("invalid", "证据时间格式不正确。");
  const normalized = value.includes(".") ? value : value.replace("Z", ".000Z");
  if (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== normalized) throw new ProjectInputError("invalid", "证据时间无效。");
  return value;
}

export function relativeRef(value: unknown): string {
  const result = text(value, "Source reference", 240, false);
  if (isAbsolute(result) || /[\\:%?#]/.test(result) || result.startsWith("~") || result.split("/").some((part) => !part || part === "." || part === "..")) throw new ProjectInputError("invalid", "请使用工程内的相对证据引用。");
  return result;
}

export function parseProjectJson(bytes: Buffer, maxBytes = 1024 * 1024): unknown {
  if (bytes.length > maxBytes) throw new ProjectInputError("invalid", "文件过大。");
  let source: string, parsed: unknown;
  try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes); parsed = JSON.parse(source); }
  catch { throw new ProjectInputError("invalid", "文件不是有效的 UTF-8 JSON。"); }
  const stack: Array<Set<string> | null> = [];
  let keys = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '"') {
      const start = i++;
      for (; i < source.length; i++) { if (source[i] === "\\") i++; else if (source[i] === '"') break; }
      let next = i + 1; while (/\s/.test(source[next] ?? "") && next < source.length) next++;
      const current = stack[stack.length - 1];
      if (source[next] === ":" && current) {
        const key = JSON.parse(source.slice(start, i + 1)) as string;
        if (current.has(key) || ++keys > 50000) throw new ProjectInputError("invalid", "JSON 包含重复字段或过多字段。");
        current.add(key);
      }
    } else if (c === "{" || c === "[") {
      stack.push(c === "{" ? new Set() : null);
      if (stack.length > 32) throw new ProjectInputError("invalid", "JSON 层级过深。");
    } else if (c === "}" || c === "]") stack.pop();
  }
  return parsed;
}
