import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import * as child_process from 'node:child_process';
import { PlanConversation } from '../slack/plan-conversation.js';
import { createPlanningDraftDoctor } from '../slack/planning-draft-doctor.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof child_process>();
  return { ...actual, spawn: vi.fn() };
});

const mockSpawn = vi.mocked(child_process.spawn);

const PLAN_YAML = `name: "Doctor Cwd"
onFinish: none
tasks:
  - id: implement
    description: "Implement the change"
    prompt: "Do the work"
    dependencies: []
`;

function fakePlannerChild(stdout: string, beforeClose: () => void): any {
  const proc = new EventEmitter() as any;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = vi.fn();
  setTimeout(() => {
    beforeClose();
    proc.stdout.emit('data', Buffer.from(stdout));
    proc.emit('close', 0);
  }, 0);
  return proc;
}

function writeCwdReportingDoctor(dir: string): string {
  const scriptPath = join(dir, 'cwd-doctor.sh');
  const report = {
    allPassed: false,
    checks: [{ stepId: 'cwd', status: 'failed', message: 'cwd=__CWD__' }],
  };
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify(report)}' | sed "s|__CWD__|$(pwd -P)|"\nexit 1\n`,
    'utf8',
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe('planning draft doctor working directory', () => {
  let root: string;
  let scriptPath: string;
  let worktree: string;
  let elsewhere: string;
  let originalCwd: string;

  beforeEach(() => {
    mockSpawn.mockReset();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'doctor-cwd-')));
    scriptPath = writeCwdReportingDoctor(root);
    worktree = join(root, 'nested', 'worktree');
    elsewhere = join(root, 'elsewhere');
    for (const dir of [worktree, elsewhere]) {
      rmSync(dir, { recursive: true, force: true });
      child_process.execFileSync('mkdir', ['-p', dir]);
    }
    originalCwd = process.cwd();
    process.chdir(elsewhere);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(root, { recursive: true, force: true });
  });

  it('runs the doctor script in the configured cwd', async () => {
    const doctor = createPlanningDraftDoctor(scriptPath, { cwd: worktree });

    const result = await doctor(PLAN_YAML);

    expect(result.diagnostics).toContain(`cwd: cwd=${worktree}`);
  });

  it('resolves a relative script path against the process cwd before changing cwd', async () => {
    const doctor = createPlanningDraftDoctor(relative(process.cwd(), scriptPath), { cwd: worktree });

    const result = await doctor(PLAN_YAML);

    expect(result.infrastructureError).toBeUndefined();
    expect(result.diagnostics).toContain(`cwd: cwd=${worktree}`);
  });

  it('runs the doctor in the conversation working directory, not the process cwd', async () => {
    const conversation = new PlanConversation({
      workingDir: worktree,
      threadTs: 'doctor-cwd',
      plannerRetryLimit: 0,
      planDoctorRepairLimit: 0,
      planDoctorScriptPath: scriptPath,
    });
    const draftPath = conversation.planDraftFilePath();
    if (!draftPath) throw new Error('expected a plan draft path');
    mockSpawn.mockReturnValueOnce(
      fakePlannerChild('Drafted the plan.', () => writeFileSync(draftPath, PLAN_YAML, 'utf8')),
    );

    const reply = await conversation.sendMessage('Draft the approved plan');

    expect(reply).toContain(`cwd=${worktree}`);
    expect(reply).not.toContain(`cwd=${elsewhere}`);
  });
});
