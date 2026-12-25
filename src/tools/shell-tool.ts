import { extractCommandPrefix, isHighRiskOrOutsideShellCommand, isSafeReadOnlyShellCommand } from '../security/approvals.js';
import type { CodingToolOptions } from './index.js';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import type { ToolRegistry } from 'flux-mind';
import { WorkspacePolicy } from '../security/policy.js';

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
      windowsHide: true,
      stdio: 'ignore',
    });
    // Restricted Windows hosts can deny taskkill even for our own shell.
    const terminateShell = (): void => {
      if (child.exitCode === null && child.signalCode === null && !child.killed) {
        child.kill('SIGKILL');
      }
    };
    killer.once('error', terminateShell);
    killer.once('exit', code => {
      if (code !== 0) terminateShell();
    });
    killer.unref();
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

export function registerShellTool(
  registry: ToolRegistry,
  policy: WorkspacePolicy,
  options?: CodingToolOptions & { defaultTimeoutMs?: number },
): void {
  registry.register({
    name: 'run_shell',
    description: 'Run a shell command in the workspace.',
    effect: 'write',
    parametersSchema: {
      type: 'object',
      properties: { command: { type: 'string' }, cwd: { type: 'string' }, timeoutMs: { type: 'number' } },
      required: ['command'],
      additionalProperties: false,
    },
    execute: async (args, signal) => {
      const command = typeof args.command === 'string' ? args.command : '';
      const location = await policy.assertShellAllowed(
        command,
        typeof args.cwd === 'string' ? args.cwd : undefined,
      );
      if (signal?.aborted) throw new Error('Shell command aborted');
      const { approvals } = options ?? {};
      const mode = policy.getMode();
      const needsApproval = mode === 'ask' || (
        mode === 'workspace-write'
        && !isSafeReadOnlyShellCommand(command)
        && isHighRiskOrOutsideShellCommand(command, policy.getWorkspaceRoot())
        && !approvals?.isPrefixAllowed(command)
      );
      if (needsApproval) {
        const decision = await approvals?.requestApproval({
          kind: 'shell',
          toolName: 'run_shell',
          summary: command,
          command,
          prefix: extractCommandPrefix(command),
        }, signal);
        if (!decision || decision === 'deny') {
          throw new Error(`Permission denied by user for run_shell: ${command}`);
        }
        await policy.assertShellAllowed(command, location.cwd);
        signal?.throwIfAborted();
      }
      const requestedTimeout = typeof args.timeoutMs === 'number'
        ? args.timeoutMs
        : options?.shellTimeoutMs ?? options?.defaultTimeoutMs ?? 30000;
      const timeoutMs = Math.min(120000, Math.max(1000, requestedTimeout));
      const startedAt = Date.now();

      return await new Promise<string>((resolve, reject) => {
        const isWindows = process.platform === 'win32';
        const child = isWindows
          ? spawn('powershell.exe', [
            '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
            '[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.Encoding]::UTF8; ' + command,
          ], { cwd: location.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
          : spawn(fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh', ['-c', command], {
            cwd: location.cwd,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let completed = false;
        child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
        child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
        const timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(child);
        }, timeoutMs);
        const abort = (): void => {
          killProcessTree(child);
          if (!completed) {
            completed = true;
            clearTimeout(timer);
            reject(new Error('Shell command aborted'));
          }
        };
        signal?.addEventListener('abort', abort, { once: true });
        child.on('error', (error) => {
          if (completed) return;
          completed = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          reject(error);
        });
        child.on('close', (code) => {
          options?.onWorkspaceMutated?.();
          if (completed) return;
          completed = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          const truncate = (value: string): string => value.length <= 32768
            ? value
            : `${value.slice(0, 16384)}\n[... truncated ${value.length - 32768} chars ...]\n${value.slice(-16384)}`;
          resolve(`exit_code: ${code ?? 'null'}\ntimed_out: ${timedOut}\nduration_ms: ${Date.now() - startedAt}\ncwd: ${location.relCwd}\nstdout:\n${truncate(stdout) || '(empty)'}\nstderr:\n${truncate(stderr) || '(empty)'}`);
        });
      });
    },
  });
}
