import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveLiveManagedGatewayDistFence } from "../../scripts/lib/live-gateway-dist-fence.mts";
import {
  buildPackageArtifacts,
  packOpenClawPackageForDocker,
} from "../../scripts/package-openclaw-for-docker.mts";

// Native artifact lock publication is independently tested by dist-artifact-ownership.test.ts.
// This suite controls the lock boundary so it verifies package admission and real fixture files.
vi.mock("../../scripts/lib/dist-artifact-ownership.mts", () => ({
  withDistArtifactOwnership: vi.fn(async (_root: string, run: () => Promise<unknown>) => run()),
}));

vi.mock("../../scripts/lib/live-gateway-dist-fence.mts", () => ({
  resolveLiveManagedGatewayDistFence: vi.fn(),
}));

let root: string;
let marker: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "package-dist-protection-"));
  marker = path.join(root, "dist", "session-transcript.worker.js");
  await fs.mkdir(path.dirname(marker), { recursive: true });
  await fs.writeFile(marker, "live worker");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
  vi.resetAllMocks();
});

it("package build refuses before deleting the live Gateway artifact or invoking the compiler", async () => {
  vi.mocked(resolveLiveManagedGatewayDistFence).mockResolvedValue({
    refuse: true,
    message: "Gateway is using dist",
  });
  const runImpl = vi.fn(async () => {});
  await expect(buildPackageArtifacts(root, { runImpl })).rejects.toThrow(
    "separate detached Git worktree",
  );
  expect(await fs.readFile(marker, "utf8")).toBe("live worker");
  expect(runImpl).not.toHaveBeenCalled();
  expect(resolveLiveManagedGatewayDistFence).toHaveBeenCalledWith(
    await fs.realpath(root),
    expect.any(Object),
  );
});

it("isolated package build cleans stale artifacts before compiling", async () => {
  vi.mocked(resolveLiveManagedGatewayDistFence).mockResolvedValue({ refuse: false });
  const runImpl = vi.fn(async () => {
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });
  await buildPackageArtifacts(root, { runImpl });
  expect(runImpl).toHaveBeenCalledWith("pnpm", ["run", "build"], root, expect.any(Object));
});

it("pack-only also refuses before modifying the package source", async () => {
  vi.mocked(resolveLiveManagedGatewayDistFence).mockResolvedValue({
    refuse: true,
    message: "Gateway is using dist",
  });
  const prepareChangelog = vi.fn(async () => {});
  await expect(
    packOpenClawPackageForDocker(root, path.join(root, "out"), { prepareChangelog }),
  ).rejects.toThrow("Gateway is using dist");
  expect(prepareChangelog).not.toHaveBeenCalled();
  expect(await fs.readFile(marker, "utf8")).toBe("live worker");
});
