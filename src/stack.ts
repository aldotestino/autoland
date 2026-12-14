import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { exec } from "./exec";
import type { StackLayer } from "./github";

export class StackRebaseFailed extends Schema.TaggedError<
  StackRebaseFailed,
  { readonly brand: unique symbol }
>()("StackRebaseFailed", {
  message: Schema.String,
}) {}

export type StackPlan =
  | {
      readonly _tag: "Rebase";
      /** The head of the merged PR right below, whose commits must not be replayed. */
      readonly below: string | undefined;
      /** The PR and every open PR above it, bottom up. */
      readonly layers: ReadonlyArray<StackLayer>;
    }
  | { readonly _tag: "Blocked"; readonly reason: string };

/**
 * What a rebase of PR `number` onto its base must move. GitHub merges a stack only while
 * its history is linear, so every open PR above it moves too. Only the lowest open PR can
 * go onto the base: one still open below it must merge first.
 */
export const planStackRebase = (stack: ReadonlyArray<StackLayer>, number: number): StackPlan => {
  const index = stack.findIndex((layer) => layer.number === number);
  const self = stack[index];
  if (self === undefined) {
    return { _tag: "Blocked", reason: `GitHub does not list PR #${number} in its stack.` };
  }
  const openBelow = stack.slice(0, index).find((layer) => layer.open);
  if (openBelow !== undefined) {
    return {
      _tag: "Blocked",
      reason: `PR #${openBelow.number}, below it in the stack, is still open and must merge first.`,
    };
  }
  const layers = stack.slice(index).filter((layer) => layer.open);
  if (layers.some((layer) => layer.repoId === null || layer.repoId !== self.repoId)) {
    return { _tag: "Blocked", reason: "Its stack has branches in more than one repository." };
  }
  const previous = stack[index - 1];
  return { _tag: "Rebase", below: previous?.merged ? previous.head : undefined, layers };
};

export type StackRebaseResult =
  | { readonly _tag: "Pushed"; readonly head: string }
  | { readonly _tag: "Conflict"; readonly ref: string; readonly detail: string };

/**
 * Rebases a stack's open branches onto the base in a new worktree, as `gh stack rebase`
 * does, and pushes them in one atomic push. Each branch is leased to the head that was
 * checked, so a push made meanwhile is never overwritten.
 */
export class StackRebase extends Context.Service<
  StackRebase,
  {
    readonly run: (input: {
      /** The repository holding the stack's branches. */
      readonly url: string;
      readonly baseTip: string;
      readonly below: string | undefined;
      readonly layers: ReadonlyArray<StackLayer>;
    }) => Effect.Effect<StackRebaseResult, StackRebaseFailed>;
  }
>()("autoland/StackRebase") {
  /** Works from `directory`, a checkout of the target repository, as Repair does. */
  static readonly layerIn = (directory: string) =>
    Layer.effect(
      StackRebase,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

        const git = (args: ReadonlyArray<string>, cwd = directory) =>
          // Attached: ssh and commit signing may need to ask for a passphrase.
          exec("git", ["-C", cwd, ...args], { attached: true }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.mapError((cause) => new StackRebaseFailed({ message: cause.message })),
          );

        const output = (result: { readonly stdout: string; readonly stderr: string }) =>
          (result.stdout + result.stderr).trim();

        const ok = (args: ReadonlyArray<string>, cwd?: string) =>
          git(args, cwd).pipe(
            Effect.flatMap((result) =>
              result.exitCode === 0
                ? Effect.succeed(result.stdout.trim())
                : Effect.fail(
                    new StackRebaseFailed({ message: `git ${args[0]}: ${output(result)}` }),
                  ),
            ),
          );

        const isAncestor = (ancestor: string, commit: string, cwd: string) =>
          git(["merge-base", "--is-ancestor", ancestor, commit], cwd).pipe(
            Effect.flatMap((result) =>
              result.exitCode === 0 || result.exitCode === 1
                ? Effect.succeed(result.exitCode === 0)
                : Effect.fail(new StackRebaseFailed({ message: output(result) })),
            ),
          );

        return StackRebase.of({
          run: Effect.fn("StackRebase.run")(function* ({ url, baseTip, below, layers }) {
            const first = layers[0];
            if (first === undefined) {
              return yield* new StackRebaseFailed({ message: "The stack has no open branches." });
            }
            yield* ok([
              "fetch",
              "--no-tags",
              "--",
              url,
              baseTip,
              ...layers.map((layer) => layer.head),
              ...(below === undefined ? [] : [below]),
            ]);
            const parent = yield* fs
              .makeTempDirectory({ prefix: "autoland-stack." })
              .pipe(Effect.mapError((cause) => new StackRebaseFailed({ message: cause.message })));
            const worktree = path.join(parent, "worktree");

            const rebase = Effect.gen(function* () {
              yield* ok(["worktree", "add", "--detach", worktree, first.head]);
              // If GitHub has not already moved the PR off a squash-merged PR below it,
              // that PR's original commits are still in the branch and must be left out.
              let upstream =
                below !== undefined && (yield* isAncestor(below, first.head, worktree))
                  ? below
                  : baseTip;
              let onto = baseTip;
              const moved: Array<{ ref: string; from: string; to: string }> = [];
              for (const layer of layers) {
                const previous = moved.at(-1);
                if (previous !== undefined) {
                  if (!(yield* isAncestor(previous.from, layer.head, worktree))) {
                    return yield* new StackRebaseFailed({
                      message: `${layer.ref} is not on top of ${previous.ref}, so the stack is not linear. Run \`gh stack rebase\` and push, then rerun.`,
                    });
                  }
                  upstream = previous.from;
                  onto = previous.to;
                  yield* ok(["checkout", "--detach", layer.head], worktree);
                }
                const result = yield* git(["rebase", "--onto", onto, upstream], worktree);
                if (result.exitCode !== 0) {
                  yield* git(["rebase", "--abort"], worktree).pipe(Effect.ignore);
                  return { _tag: "Conflict", ref: layer.ref, detail: output(result) } as const;
                }
                moved.push({
                  ref: layer.ref,
                  from: layer.head,
                  to: yield* ok(["rev-parse", "HEAD"], worktree),
                });
              }
              const changed = moved.filter((layer) => layer.to !== layer.from);
              if (changed.length > 0) {
                yield* ok(
                  [
                    "push",
                    "--atomic",
                    ...changed.map(
                      (layer) => `--force-with-lease=refs/heads/${layer.ref}:${layer.from}`,
                    ),
                    "--",
                    url,
                    ...changed.map((layer) => `${layer.to}:refs/heads/${layer.ref}`),
                  ],
                  worktree,
                );
              }
              return { _tag: "Pushed", head: moved[0]?.to ?? first.head } as const;
            });

            return yield* rebase.pipe(
              Effect.ensuring(
                git(["worktree", "remove", "--force", worktree]).pipe(
                  Effect.ignore,
                  Effect.andThen(fs.remove(parent, { recursive: true }).pipe(Effect.ignore)),
                ),
              ),
            );
          }),
        });
      }),
    );

  static readonly layer = StackRebase.layerIn(".");
}
