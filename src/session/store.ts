import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Blackboard } from 'flux-mind';
import { resolveHomeDir } from '../config/store.js';
import { normalizePermissionMode, type SessionRecord, type SessionSummary } from '../types.js';
import { workspaceBucketId } from '../workspace/context.js';

type SessionInit = Pick<SessionRecord, 'workspaceRoot' | 'provider' | 'protocol' | 'model' | 'mode'>
  & Partial<Pick<SessionRecord, 'title' | 'gitBranch' | 'reasoningEffort' | 'depth' | 'blackboard'>>;

export class SessionStore {
  private readonly homeDir: string;

  constructor(options: { homeDir?: string } = {}) {
    this.homeDir = resolveHomeDir(options.homeDir);
  }

  private directory(root: string): string {
    return path.join(this.homeDir, 'sessions', workspaceBucketId(root));
  }

  createSession(init: SessionInit): SessionRecord {
    const now = Date.now();
    const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    return {
      version: 1,
      id: `${stamp}-${randomBytes(3).toString('hex')}`,
      title: init.title ?? 'New session',
      workspaceRoot: init.workspaceRoot,
      gitBranch: init.gitBranch ?? null,
      createdAt: now,
      updatedAt: now,
      provider: init.provider,
      protocol: init.protocol,
      model: init.model,
      reasoningEffort: init.reasoningEffort,
      mode: init.mode,
      ...(init.depth !== undefined ? { depth: init.depth } : {}),
      turns: [],
      blackboard: init.blackboard ?? new Blackboard().exportState(),
    };
  }

  saveSession(record: SessionRecord): void {
    if (!/^[\w-]+$/.test(record.id)) throw new Error('Invalid session ID');
    const dir = this.directory(record.workspaceRoot);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, record.id + '.json');
    const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
    record.updatedAt = Date.now();
    fs.writeFileSync(temp, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  }

  private ids(root: string): string[] {
    const dir = this.directory(root);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(file => /^[\w-]+\.json$/.test(file)).map(file => file.slice(0, -5));
  }

  private read(root: string, id: string): SessionRecord {
    const file = path.join(this.directory(root), id + '.json');
    const record: SessionRecord = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (record.id !== id || record.version !== 1 || path.resolve(record.workspaceRoot) !== path.resolve(root)) {
      throw new Error(`Invalid session: ${id}`);
    }
    record.mode = normalizePermissionMode(record.mode);
    return record;
  }

  loadSession(root: string, idOrPrefix: string): SessionRecord | null {
    const matches = this.ids(root).filter(id => id.startsWith(idOrPrefix));
    if (matches.includes(idOrPrefix)) return this.read(root, idOrPrefix);
    if (matches.length > 1) throw new Error(`Ambiguous session prefix: ${idOrPrefix}`);
    return matches[0] ? this.read(root, matches[0]) : null;
  }

  loadLatestSession(root: string): SessionRecord | null {
    const latest = this.listSessions(root, 1)[0];
    return latest ? this.read(root, latest.id) : null;
  }

  listSessions(root: string, limit = 20): SessionSummary[] {
    return this.ids(root).map(id => {
      const { title, workspaceRoot, gitBranch, createdAt, updatedAt, provider, model, turns } = this.read(root, id);
      return {
        id, title, workspaceRoot, gitBranch, createdAt, updatedAt, provider, model,
        turnCount: turns.length,
      };
    }).sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id)).slice(0, limit);
  }

  renameSession(root: string, id: string, title: string): SessionRecord {
    const record = this.loadSession(root, id);
    if (!record) throw new Error(`Session not found: ${id}`);
    record.title = title;
    this.saveSession(record);
    return record;
  }
}
