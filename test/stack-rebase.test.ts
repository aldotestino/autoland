import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path } from "effect";
import { exec } from "../src/exec";
import type { StackLayer } from "../src/github";
import { StackRebase } from "../src/stack";

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  exec("git", ["-C", cwd, ...args]).pipe(
    Effect.flatMap((result) =>
      result.exitCode === 0
        ? Effect.succeed(result.stdout.trim())
        : Effect.die(new Error(`git ${args.join(" ")}: ${result.stderr}`)),
    ),
  );

const layer = (number: number, ref: string, head: string): StackLayer => ({
  number,
  ref,
  head,
  open: true,
  merged: false,
  repoId: 1,
});

/**
 * Real git against a local remote shaped like a GitHub stack whose bottom PR was
 * squash-merged: `main` holds the squash, `feature` and `upper` still sit on the
 * original commit of `lower`.
 */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "autoland-stack-test." });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const target = path.join(root, "target");

  yield* git(root, "init", "-q", "--bare", "-b", "main", origin);
  for (const repo of [seed, target]) {
    yield* git(root, "init", "-q", "-b", "main", repo);
    yield* git(repo, "config", "user.name", "Test");
    yield* git(repo, "config", "user.email", "test@example.com");
    yield* git(repo, "config", "commit.gpgsign", "false");
  }

  const commit = Effect.fn("commit")(function* (file: string, content: string, message: string) {
    yield* fs.writeFileString(path.join(seed, file), content);
    yield* git(seed, "add", file);
    yield* git(seed, "commit", "-q", "-m", message);
    return yield* git(seed, "rev-parse", "HEAD");
  });

  yield* commit("app.txt", "one\n", "initial");
  yield* git(seed, "switch", "-q", "-c", "lower");
  const lower = yield* commit("lower.txt", "lower\n", "lower");
  yield* git(seed, "switch", "-q", "-c", "feature");
  const feature = yield* commit("feature.txt", "feature\n", "feature");
  yield* git(seed, "switch", "-q", "-c", "upper");
  const upper = yield* commit("upper.txt", "upper\n", "upper");
  yield* git(seed, "switch", "-q", "main");
  // Review fixes make the squash a different patch, so git cannot drop the original.
  yield* commit("lower.txt", "lower, reviewed\n", "lower (squashed)");
  const base = yield* commit("app.txt", "two\n", "unrelated");
  yield* git(seed, "push", "-q", origin, "main", "lower", "feature", "upper");

  return {
    origin,
    seed,
    target,
    base,
    lower,
    layers: [layer(2, "feature", feature), layer(3, "upper", upper)],
    commit,
  };
});

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
);

/** Runs `test` on a fresh fixture, with the rebase working from its target checkout. */
const withStack = <A, E, R>(test: (repo: Effect.Success<typeof setup>) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const repo = yield* setup;
    return yield* test(repo).pipe(Effect.provide(StackRebase.layerIn(repo.target)));
  }).pipe(Effect.scoped, Effect.provide(services));

const rebase = (input: Parameters<StackRebase["Service"]["run"]>[0]) =>
  StackRebase.use((service) => service.run(input));

describe("StackRebase", () => {
  it.effect("moves the stack onto the base, leaving out the squash-merged PR", () =>
    withStack((repo) =>
      Effect.gen(function* () {
        const result = yield* rebase({
          url: repo.origin,
          baseTip: repo.base,
          below: repo.lower,
          layers: repo.layers,
        });
        const feature = yield* git(repo.origin, "rev-parse", "feature");
        assert.deepStrictEqual(result, { _tag: "Pushed", head: feature });
        assert.strictEqual(yield* git(repo.origin, "rev-parse", "feature~1"), repo.base);
        assert.strictEqual(yield* git(repo.origin, "rev-parse", "upper~1"), feature);
        assert.strictEqual(
          yield* git(repo.origin, "log", "--format=%s", "main..upper"),
          "upper\nfeature",
        );
        // The temporary worktree is gone.
        assert.notInclude(yield* git(repo.target, "worktree", "list"), "autoland-stack.");
      }),
    ),
  );

  it.effect("does a plain rebase when GitHub already moved the PR off the merged one", () =>
    withStack((repo) =>
      Effect.gen(function* () {
        // As GitHub leaves a stack after its bottom PR merges: on the squash, not on `lower`.
        yield* git(repo.seed, "switch", "-q", "-c", "moved", "main~1");
        const head = yield* repo.commit("feature.txt", "feature\n", "feature");
        yield* git(repo.seed, "push", "-q", repo.origin, "moved");
        const result = yield* rebase({
          url: repo.origin,
          baseTip: repo.base,
          below: repo.lower,
          layers: [layer(2, "moved", head)],
        });
        assert.strictEqual(result._tag, "Pushed");
        assert.strictEqual(yield* git(repo.origin, "rev-parse", "moved~1"), repo.base);
        assert.strictEqual(yield* git(repo.origin, "log", "--format=%s", "main..moved"), "feature");
      }),
    ),
  );

  it.effect("reports a conflict and pushes nothing", () =>
    withStack((repo) =>
      Effect.gen(function* () {
        const base = yield* repo.commit("feature.txt", "clash\n", "clashes with feature");
        yield* git(repo.seed, "push", "-q", repo.origin, "main");
        const result = yield* rebase({
          url: repo.origin,
          baseTip: base,
          below: repo.lower,
          layers: repo.layers,
        });
        assert.strictEqual(result._tag === "Conflict" && result.ref, "feature");
        assert.strictEqual(yield* git(repo.origin, "rev-parse", "feature"), repo.layers[0]?.head);
      }),
    ),
  );

  it.effect("overwrites nothing when a branch moved after it was checked", () =>
    withStack((repo) =>
      Effect.gen(function* () {
        yield* git(repo.seed, "switch", "-q", "upper");
        yield* repo.commit("upper.txt", "pushed meanwhile\n", "pushed meanwhile");
        yield* git(repo.seed, "push", "-q", repo.origin, "upper");
        const moved = yield* git(repo.origin, "rev-parse", "upper");
        const error = yield* Effect.flip(
          rebase({ url: repo.origin, baseTip: repo.base, below: repo.lower, layers: repo.layers }),
        );
        assert.include(error.message, "git push");
        // Atomic: the branch that could have moved did not either.
        assert.strictEqual(yield* git(repo.origin, "rev-parse", "feature"), repo.layers[0]?.head);
        assert.strictEqual(yield* git(repo.origin, "rev-parse", "upper"), moved);
      }),
    ),
  );
});
