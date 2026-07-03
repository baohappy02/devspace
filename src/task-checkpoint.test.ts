import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEVSPACE_TASK_CHECKPOINT_MAX_MS,
  isTaskCheckpointExemptPath,
  TaskCheckpointManager,
  taskHeartbeatText,
} from "./task-checkpoint.js";

testSoftAndHardGuards();
await testReadCoverageAndCheckpointReset();
await testMutationThresholdsAndElapsedTime();

function testSoftAndHardGuards(): void {
  const workspace = { root: "/tmp/devspace-task-checkpoint-soft" };
  const soft = new TaskCheckpointManager({ hardGuards: false, now: () => 1_000 });
  const initial = soft.status(workspace);

  assert.equal(initial.due, true);
  assert.deepEqual(initial.dueReasons, ["before_first_source_edit"]);
  assert.equal(soft.requireClear(workspace, "write_file").due, true);
  assert.match(taskHeartbeatText(initial), /Task checkpoint heartbeat:/);

  const hard = new TaskCheckpointManager({ hardGuards: true, now: () => 1_000 });
  assert.throws(
    () => hard.requireClear(workspace, "write_file"),
    /Task checkpoint heartbeat required before write_file/,
  );
  assert.equal(hard.requireClear(workspace, "write_file", { path: "brainstorm/plan.md" }).due, false);
  assert.equal(isTaskCheckpointExemptPath("src/feature.ts"), false);
  assert.equal(isTaskCheckpointExemptPath("brainstorm/plan.md"), true);
}

async function testReadCoverageAndCheckpointReset(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "devspace-task-checkpoint-read-"));
  let now = 10_000;
  const workspace = { root };
  const manager = new TaskCheckpointManager({ now: () => now });

  try {
    manager.recordRead(workspace, "brainstorm/plan.md", {
      offset: 1,
      returnedLines: 2,
      totalLines: 5,
      truncated: true,
      nextOffset: 3,
    });
    assert.throws(
      () => complete(manager, workspace),
      /task_checkpoint requires planPath to be fully reread/,
    );

    now += 1;
    manager.recordRead(workspace, "brainstorm/plan.md", {
      offset: 3,
      returnedLines: 3,
      totalLines: 5,
      truncated: false,
    });
    const accepted = complete(manager, workspace);
    assert.equal(accepted.due, false);
    assert.equal(accepted.checkpointCount, 1);
    assert.equal(accepted.planPath, "brainstorm/plan.md");

    assert.throws(
      () => complete(manager, workspace),
      /task_checkpoint requires planPath to be fully reread/,
    );
    now += 1;
    manager.recordRead(workspace, "brainstorm/plan.md", {
      offset: 1,
      returnedLines: 1,
      totalLines: 1,
      truncated: false,
    });
    assert.equal(complete(manager, workspace).checkpointCount, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function testMutationThresholdsAndElapsedTime(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "devspace-task-checkpoint-edit-"));
  let now = 100_000;
  const workspace = { root };
  const manager = new TaskCheckpointManager({ now: () => now });

  try {
    manager.recordRead(workspace, "brainstorm/plan.md", {
      offset: 1,
      returnedLines: 1,
      totalLines: 1,
      truncated: false,
    });
    complete(manager, workspace);

    assert.equal(manager.recordMutation(workspace, "src/a.ts").due, false);
    assert.equal(manager.recordMutation(workspace, "src/a.ts").editedSourceFileCount, 1);
    assert.equal(manager.recordMutation(workspace, "package-lock.json").editedSourceFileCount, 1);
    assert.equal(manager.recordMutation(workspace, "src/b.ts").due, false);
    const third = manager.recordMutation(workspace, "src/c.ts");
    assert.equal(third.due, true);
    assert.deepEqual(third.dueReasons, ["edited_source_files"]);

    now += 1;
    manager.recordRead(workspace, "brainstorm/plan.md", {
      offset: 1,
      returnedLines: 1,
      totalLines: 1,
      truncated: false,
    });
    assert.equal(complete(manager, workspace).due, false);

    now += DEVSPACE_TASK_CHECKPOINT_MAX_MS;
    const elapsed = manager.status(workspace);
    assert.equal(elapsed.due, true);
    assert.deepEqual(elapsed.dueReasons, ["elapsed_minutes"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function complete(
  manager: TaskCheckpointManager,
  workspace: { root: string },
) {
  return manager.complete(workspace, {
    planPath: "brainstorm/plan.md",
    planReadEvidence: "read complete truncated=false",
    changedFiles: ["src/a.ts"],
    remainingWork: "continue",
    doneCriteriaStatus: "tests pass",
    notEnoughStatus: "runtime unverified",
    sameOwnerResidue: "none observed",
    nextAction: "edit",
  });
}
