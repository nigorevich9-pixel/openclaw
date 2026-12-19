import { readFile } from "node:fs/promises";
import path from "node:path";

const pauseFile = "D:/Projects/unity-game-studio/workflows/platform/pause.json";
const normalize = (value: string) => path.win32.normalize(value).replace(/\\+$/, "").toLowerCase();

export async function pausedProducts(file = pauseFile): Promise<string[]> {
  let body: string;
  try {
    body = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const parsed = JSON.parse(body) as { products?: { product?: string }[] };
  if (
    !Array.isArray(parsed.products) ||
    parsed.products.some((row) => typeof row?.product !== "string")
  ) {
    throw new Error("Invalid studio pause.json");
  }
  return parsed.products.map((row) => normalize(row.product!));
}

export async function productPaused(project: string): Promise<boolean> {
  return isPaused(project, await pausedProducts());
}

export function isPaused(project: string | undefined, paused: string[]): boolean {
  return Boolean(project && paused.includes(normalize(project)));
}

const readOnlyActions = new Set([
  "read",
  "view_image",
  "workflow_inspect",
  "unity_kb_search",
  "sessions_list",
  "sessions_history",
  "session_status",
  "agents_list",
]);

export async function pauseAdmission({
  tool,
  params,
  projects,
  paused,
  lookup,
}: {
  tool: string;
  params: Record<string, unknown>;
  projects: (string | undefined)[];
  paused: string[];
  lookup: (key: string) => Promise<string | undefined>;
}): Promise<string | undefined> {
  if (!paused.length) return;
  const action =
    tool === "dispatch_action"
      ? String(params.id ?? "")
          .split(/[:/]/)
          .at(-1)
      : tool;
  const args =
    tool === "dispatch_action"
      ? ((params.args ?? params.arguments ?? {}) as Record<string, unknown>)
      : params;
  if (
    readOnlyActions.has(action ?? "") ||
    (action === "subagents" && ["list", "kill"].includes(String(args.action)))
  )
    return;
  const candidates = projects.filter((value): value is string => Boolean(value)).map(normalize);
  if (action === "sessions_send" && typeof args.sessionKey === "string") {
    const target = await lookup(args.sessionKey);
    if (target) candidates.push(normalize(target));
  }
  if (typeof args.command === "string") {
    for (const key of args.command.match(/agent:[a-z0-9_-]+:[a-z0-9_:-]+/gi) ?? []) {
      const target = await lookup(key);
      if (target) candidates.push(normalize(target));
    }
  }
  // Product paths in explicit tool arguments also cover unbound Director shell/CLI calls
  // and direct writes to the canonical workflow directory. This is a workflow guard,
  // not a sandbox against deliberately obfuscated shell commands.
  const references = [
    args.path,
    args.filePath,
    args.projectPath,
    args.workdir,
    args.cwd,
    args.outputDir,
    args.command,
    args.task,
    action === "sessions_spawn" ? args.message : undefined,
  ]
    .filter((value): value is string => typeof value === "string")
    .join("\n")
    .replaceAll("/", "\\")
    .toLowerCase();
  const match = paused.find(
    (root) =>
      candidates.includes(root) ||
      references.includes(root) ||
      references.includes(`\\.unity-workflows\\${path.win32.basename(root)}\\`),
  );
  if (match)
    return `PRODUCT_PAUSED_BY_OWNER: ${match}. Do not start, resume or modify this product. Read-only inspection and owner discussion remain allowed; wait for the owner to remove the pause.`;
  return undefined;
}
