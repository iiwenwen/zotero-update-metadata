// 离线入口已经执行 Node 专用套件。其余测试及包含真实窗口的混合套件在 Zotero 中执行。
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { core, ui } from "./test-suites.mjs";

const offline = new Set([...core, ...ui].map(name => name + ".spec.js"));
offline.delete("batchConfirmDialog.spec.js");
offline.delete("batchStatusDialog.spec.js");
const entries = (await readdir("test")).filter(file => /\.(spec|test)\.[jt]s$/.test(file) && !offline.has(file));
await mkdir(".scaffold/host-tests", { recursive: true });
await writeFile(".scaffold/host-tests/all.spec.js",
  entries.sort().map(file => `require(${JSON.stringify("../../test/" + file)});`).join("\n") + "\n");
