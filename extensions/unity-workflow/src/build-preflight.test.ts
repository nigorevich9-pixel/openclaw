import assert from "node:assert/strict";
import test from "node:test";
import { targetViewport, viewportProblem, playerSettingsMatch } from "./build-preflight.ts";

test("explicit target dimensions exclude grid shape and screenshot descriptions", () => {
  assert.deepEqual(targetViewport("Grid 2x3\nTarget client window: 1600\u00d7900 windowed"), {
    width: 1600,
    height: 900,
    mode: 3,
  });
  assert.deepEqual(targetViewport("Grid 2x3"), { width: 1280, height: 720, mode: 3 });
  assert.match(viewportProblem("Target client window: 1280x720", "2560x1440") ?? "", /1280x720/);
  assert.equal(viewportProblem("Target client window: 1280x720", "1280x720"), undefined);
});

test("verify the actual persisted settings, not merely a successful eval", () => {
  const target = targetViewport("");
  const settings =
    "  defaultScreenWidth: 1280\n  defaultScreenHeight: 720\n  defaultIsNativeResolution: 0\n  fullscreenMode: 3\n";
  assert.equal(playerSettingsMatch(settings, target), true);
  assert.equal(
    playerSettingsMatch(settings.replace("fullscreenMode: 3", "fullscreenMode: 0"), target),
    false,
  );
  assert.equal(
    playerSettingsMatch(
      settings.replace("defaultScreenWidth: 1280", "defaultScreenWidth: 1920"),
      target,
    ),
    false,
  );
});
