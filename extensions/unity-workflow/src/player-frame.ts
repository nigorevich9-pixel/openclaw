import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { resolveInside, sha256File } from "./io.js";

// Read the PNG header only; screenshots can be several MB.
export async function frameSize(project: string, requested?: string) {
  const file = resolveInside(project, requested);
  if (!file) return undefined;
  const handle = await open(file, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    const header = Buffer.alloc(24);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (
      bytesRead !== 24 ||
      header.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
      header.toString("ascii", 12, 16) !== "IHDR"
    )
      return undefined;
    const width = header.readUInt32BE(16);
    const height = header.readUInt32BE(20);
    return width && height ? `${width}x${height}` : undefined;
  } finally {
    await handle.close();
  }
}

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
