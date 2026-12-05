import assert from "node:assert/strict";
import test from "node:test";
import { hasVisualCriteria, interactionRequirements, sameSceneHashes } from "./evidence.ts";

test("only requested interaction requires input evidence", () => {
  assert.deepEqual(interactionRequirements("- [ ] Clicking any shape increments the score by 1."), {
    interactiveRequired: true,
    scoreRequired: true,
  });
  assert.deepEqual(
    interactionRequirements("Interaction required: no\n- No clicking, static score text."),
    { interactiveRequired: false, scoreRequired: false },
  );
  assert.deepEqual(interactionRequirements("Interaction required: yes\n- Move the character."), {
    interactiveRequired: true,
    scoreRequired: false,
  });
});

test("unchanged serialized scene data warns only for actual matching files", () => {
  assert.equal(
    sameSceneHashes(
      { level0: "a", "sharedassets0.assets": "b" },
      { level0: "a", "sharedassets0.assets": "b" },
    ),
    true,
  );
  assert.equal(sameSceneHashes({ level0: "a" }, { level0: "b" }), false);
  assert.equal(sameSceneHashes({}, {}), false);
});

test("generic score increments are not assumed to be plus one", () => {
  assert.deepEqual(
    interactionRequirements("Interaction required: yes\nClicking increases score by 10."),
    { interactiveRequired: true, scoreRequired: false },
  );
});

test("static visual acceptance can require a frame without requiring clicks", () => {
  for (const criteria of [
    "Exactly three shapes on a light background. No clicks.",
    "На экране видны фигуры. Надпись «Счёт: 0».",
    "Visual verification required: yes",
  ]) {
    assert.equal(hasVisualCriteria(criteria), true);
  }
  assert.equal(hasVisualCriteria("Compile and run the serialization tests."), false);
});
