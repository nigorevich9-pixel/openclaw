import { afterEach, expect, it, vi } from "vitest";
import { resolveLiveManagedGatewayDistFence } from "../../scripts/lib/live-gateway-dist-fence.mts";
import * as bindings from "../../src/daemon/managed-gateway-bindings.ts";
import type { GatewayServiceState } from "../../src/daemon/service-types.ts";
import { withMockedPlatform } from "../../src/test-utils/vitest-spies.js";

// Model the native reader after a failed package build removed the entrypoint.
vi.mock("../../src/daemon/managed-gateway-bindings.ts", () => ({
  discoverManagedGatewayBindings: vi.fn(async () => [{ env: {} }]),
  readManagedGatewayBindingState: vi.fn(),
  describeManagedGatewayBinding: () => "OpenClaw Gateway",
}));
vi.mock("../../src/daemon/service-layout.ts", () => ({
  summarizeGatewayServiceLayout: async () => ({ entrypoint: "missing/dist/index.js" }),
  resolveServiceEntrypoint: () => "missing/dist/index.js",
}));

afterEach(() => vi.clearAllMocks());

it.each([
  {
    runtime: { status: "stopped", state: "Ready" },
    loadState: { status: "loaded" },
    running: false,
    refuse: false,
  },
  {
    runtime: { status: "stopped", state: "Queued" },
    loadState: { status: "loaded" },
    running: false,
    refuse: true,
  },
  {
    runtime: { status: "stopped", state: "Running" },
    loadState: { status: "loaded" },
    running: false,
    refuse: true,
  },
  { runtime: { status: "unknown" }, loadState: { status: "loaded" }, running: false, refuse: true },
  {
    runtime: { status: "stopped" },
    loadState: { status: "unknown", detail: "unreadable" },
    running: false,
    refuse: true,
  },
  {
    runtime: { status: "stopped", pid: process.pid },
    loadState: { status: "loaded" },
    running: false,
    refuse: true,
  },
] satisfies Array<
  Pick<GatewayServiceState, "runtime" | "loadState" | "running"> & { refuse: boolean }
>)(
  "missing output with runtime $runtime, load $loadState: refuse=$refuse",
  async ({ runtime, loadState, running, refuse }) => {
    vi.mocked(bindings.readManagedGatewayBindingState).mockResolvedValue({
      installed: true,
      running,
      env: {},
      loadState,
      runtime,
      command: { programArguments: [process.execPath, "missing/dist/index.js", "gateway"] },
    });
    const result = await withMockedPlatform("win32", () =>
      resolveLiveManagedGatewayDistFence(process.cwd(), { env: {}, requireVerified: true }),
    );
    expect(result.refuse).toBe(refuse);
  },
);
