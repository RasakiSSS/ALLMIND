import fs from 'node:fs/promises';
import type { UndoEntry } from '../types.js';

export class UndoStack {
  private readonly entries: UndoEntry[] = [];

  push(entry: UndoEntry): void {
    this.entries.push(entry);
    if (this.entries.length > 30) this.entries.shift();
  }

  peek(): UndoEntry | undefined {
    return this.entries.at(-1);
  }

  list(): UndoEntry[] {
    return this.entries.slice().reverse();
  }

  discard(id: string): void {
    const index = this.entries.findIndex(entry => entry.id === id);
    if (index >= 0) this.entries.splice(index, 1);
  }

  async undoLast(): Promise<{ ok: boolean; message: string; entry?: UndoEntry }> {
    const entry = this.peek();
    if (!entry) return { ok: false, message: 'Nothing to undo.' };
    try {
      if (entry.existed) await fs.writeFile(entry.absPath, entry.previousContent, 'utf8');
      else await fs.rm(entry.absPath, { force: true });
      this.discard(entry.id);
      return { ok: true, message: `Undid changes to ${entry.relPath}`, entry };
    } catch (error) {
      return { ok: false, message: `Undo failed: ${String(error)}`, entry };
    }
  }
}
