import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolveInside, sha256File } from "./io.js";

export async function playerFrameMatches(
  project: string,
  requested: string | undefined,
  exe?: string,
  exeHash?: string,
) {
  const frame = resolveInside(project, requested);
  if (!frame || !exe || !exeHash) {
    return false;
  }
  try {
    const receipt = JSON.parse(
      (await readFile(frame + ".capture.json", "utf8")).replace(/^\uFEFF/, ""),
    );
    return (
      ["verified-client", "print-window-client"].includes(receipt.captureMethod) &&
      Number.isInteger(receipt.pid) &&
      receipt.pid > 0 &&
      /^0x[1-9a-f][0-9a-f]*$/i.test(receipt.windowHandle) &&
      path.resolve(receipt.exePath).toLowerCase() === path.resolve(exe).toLowerCase() &&
      receipt.exeSha256.toLowerCase() === exeHash.toLowerCase() &&
      receipt.frameSha256.toLowerCase() === (await sha256File(frame))
    );
  } catch {
    return false;
  }
}
