import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { ProjectInputError, readProjectFile } from "../projectInput";

const scratch = fs.mkdtempSync(join(tmpdir(), "penguin-project-input-"));
const file = join(scratch, "input.json");
let checks = 0;
try {
  fs.writeFileSync(file, "{}");
  assert.equal(readProjectFile(file, 16).toString(), "{}"); checks++;
  fs.writeFileSync(file, Buffer.alloc(16));
  assert.equal(readProjectFile(file, 16).length, 16); checks++;
  fs.writeFileSync(file, Buffer.alloc(17));
  assert.throws(() => readProjectFile(file, 16), ProjectInputError); checks++;
  assert.throws(() => readProjectFile(scratch, 16), ProjectInputError); checks++;

  fs.writeFileSync(file, Buffer.alloc(1024 * 1024));
  const native = require("node:fs") as typeof fs;
  const originalStat = native.fstatSync, originalRead = native.readSync, originalClose = native.closeSync;
  let bytesRead = 0, closed = 0;
  try {
    native.fstatSync = ((...args: Parameters<typeof fs.fstatSync>) => ({ ...originalStat(...args), size: 1, isFile: () => true })) as typeof fs.fstatSync;
    native.readSync = ((...args: Parameters<typeof fs.readSync>) => { const count = originalRead(...args); bytesRead += count; return count; }) as typeof fs.readSync;
    native.closeSync = ((fd: number) => { closed++; originalClose(fd); }) as typeof fs.closeSync;
    assert.throws(() => readProjectFile(file, 64), ProjectInputError); checks++;
    assert.equal(bytesRead, 65); checks++;
    assert.equal(closed, 1); checks++;
  } finally { native.fstatSync = originalStat; native.readSync = originalRead; native.closeSync = originalClose; }
  console.info(`Project input boundary tests passed: ${checks} checks`);
} finally {
  const local = relative(resolve(tmpdir()), resolve(scratch));
  if (!local || local.startsWith("..") || isAbsolute(local) || !local.startsWith("penguin-project-input-")) throw new Error("Unsafe test cleanup target");
  fs.rmSync(scratch, { recursive: true, force: true });
}
