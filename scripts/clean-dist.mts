import fs from "node:fs/promises";
import path from "node:path";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { withDistArtifactOwnership } from "./lib/dist-artifact-ownership.mts";
import { resolveLiveManagedGatewayDistFence } from "./lib/live-gateway-dist-fence.mts";
import { assertRealOutputRoot } from "./lib/output-root-guard.mjs";

/** Refuse destructive package preparation before the first write, not after dist is gone. */
export async function assertDistMutationAllowed(sourceDir: string) {
  const root = await fs.realpath(sourceDir);
  assertRealOutputRoot(path.join(root, "dist"));
  const fence = await resolveLiveManagedGatewayDistFence(root, {
    // The Windows studio runs its Gateway via a native scheduled task. An
    // unavailable service observation is not permission to erase that checkout.
    requireVerified: process.platform === "win32",
  });
  if (fence.refuse) {
    throw new Error(`${fence.message} For packaging, use a separate detached Git worktree.`);
  }
  return root;
}

export async function cleanDistForBuild(sourceDir: string) {
  await withDistArtifactOwnership(sourceDir, async () => {
    const root = await assertDistMutationAllowed(sourceDir);
    console.error("==> Cleaning OpenClaw package artifacts");
    await fs.rm(path.join(root, "dist"), { force: true, recursive: true });
  });
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  await cleanDistForBuild(process.cwd());
}
