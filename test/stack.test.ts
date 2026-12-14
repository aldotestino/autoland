import { assert, describe, it } from "@effect/vitest";
import type { StackLayer } from "../src/github";
import { planStackRebase } from "../src/stack";

const layer = (number: number, overrides: Partial<StackLayer> = {}): StackLayer => ({
  number,
  ref: `branch-${number}`,
  head: String(number).repeat(40).slice(0, 40),
  open: true,
  merged: false,
  repoId: 1,
  ...overrides,
});
const merged = (number: number) => layer(number, { open: false, merged: true });

describe("planStackRebase", () => {
  it("moves the PR and every open PR above it, leaving out the merged one below", () => {
    const plan = planStackRebase([merged(1), layer(2), layer(3)], 2);
    assert.deepStrictEqual(plan, {
      _tag: "Rebase",
      below: merged(1).head,
      layers: [layer(2), layer(3)],
    });
  });

  it("needs no merged PR below the bottom of a stack", () => {
    const plan = planStackRebase([layer(1), layer(2)], 1);
    assert.deepStrictEqual(plan, {
      _tag: "Rebase",
      below: undefined,
      layers: [layer(1), layer(2)],
    });
  });

  it("skips PRs above it that were closed without merging", () => {
    const plan = planStackRebase([layer(1), layer(2, { open: false }), layer(3)], 1);
    assert.deepStrictEqual(plan._tag === "Rebase" && plan.layers, [layer(1), layer(3)]);
  });

  it("refuses while a PR below it is open", () => {
    const plan = planStackRebase([layer(1), layer(2)], 2);
    assert.deepStrictEqual(plan, {
      _tag: "Blocked",
      reason: "PR #1, below it in the stack, is still open and must merge first.",
    });
  });

  it("refuses a stack with branches in another repository", () => {
    const plan = planStackRebase([layer(1), layer(2, { repoId: 2 })], 1);
    assert.strictEqual(plan._tag, "Blocked");
  });

  it("refuses a PR the stack does not list", () => {
    assert.strictEqual(planStackRebase([layer(1)], 9)._tag, "Blocked");
  });
});
