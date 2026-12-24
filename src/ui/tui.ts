import { emitKeypressEvents } from 'node:readline';
import type { Key } from 'node:readline';
import type { TraceEvent } from 'flux-mind';
import type { AllmindSession } from '../agent.js';
import type { ApprovalDecision, ApprovalRequest } from '../types.js';
import { completeSlashCommand, extractAtMentionToken, formatFileMention } from './completer.js';
import { ComposerState } from './composer.js';
import { handleSlashCommand, Studio, warnMissingKey } from './commands.js';
import { formatDiffCard, paint, plain } from './diff-view.js';
import { TerminalRenderer } from './terminal.js';

export { ComposerState } from './composer.js';

interface Choice {
  label: string;
  replacement: string;
  start: number;
  end: number;
}

interface PendingApproval {
  request: ApprovalRequest;
  finish: (decision: ApprovalDecision) => void;
}

const spinner = [...'⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'];
const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function cells(char: string): number {
  if (/^[\p{Mark}\u200d]+$/u.test(char)) return 0;
  return /[\p{Emoji_Presentation}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff01-\uff60]/u.test(char) ? 2 : 1;
}

function clip(text: string, width: number): string {
  let output = '';
  for (const { segment } of segments.segment(plain(text).replace(/[\n\t]/g, ' '))) {
    width -= cells(segment);
    if (width < 0) break;
    output += segment;
  }
  return output;
}

function composerRows(state: ComposerState, width: number, limit: number) {
  const rows = ['› '];
  let column = 2;
  let cursorRow = 0;
  let cursorCol = column;
  for (const { index, segment } of segments.segment(state.buffer)) {
    const char = segment === '\t' ? '  ' : segment;
    const size = char === '  ' ? 2 : cells(char);
    if (char === '\n' || column + size > width) {
      rows.push('  ');
      column = 2;
    }
    if (char !== '\n') {
      rows[rows.length - 1] += char;
      column += size;
    }
    if (index < state.cursor) {
      cursorRow = rows.length - 1;
      cursorCol = column;
    }
  }
  const start = Math.max(0, cursorRow - limit + 1);
  return { lines: rows.slice(start, start + limit), row: cursorRow - start, column: cursorCol };
}

export class AllmindTui {
  readonly composer = new ComposerState();
  private readonly approvals: PendingApproval[] = [];
  private choices: Choice[] = [];
  private selection = 0;
  private generation = 0;
  private frame = 0;
  private currentStep = '';
  private currentTool = '';
  private renderedRows = 0;
  private cursorRow = 0;
  private partial = '';
  private reasoning = '';
  private approvalInput = '';
  private lastInterrupt = 0;
  private enterTimer?: NodeJS.Timeout;
  private dirty = false;
  private closed = false;
  private complete?: () => void;
  private pendingTab = false;
  private discardPaste = false;

  constructor(
    readonly session: AllmindSession,
    readonly renderer = new TerminalRenderer(),
    readonly studio = new Studio(),
    private readonly input = process.stdin,
    private readonly output = process.stdout,
  ) {}

  private header(): void {
    const info = this.session.getWorkspaceInfo();
    const record = this.session.getSessionRecord();
    const config = this.session.getActiveConfig();
    const lines = [
      '╭─ ALLMIND v0.2.0 · powered by flux-mind v2.1.0',
      `│ Workspace  ${info.workspaceRoot} (${info.gitBranch ?? 'no branch'}, ${info.gitDirtyCount} dirty) · ${info.instructionFiles.length} instruction files`,
      `│ Session    ${record.id} (${record.title})`,
      `│ Model      ${config.providerName} / ${config.model} (${config.protocol} · effort:${config.reasoningEffort ?? 'default'})`,
      `╰─ Mode      ${this.session.policy.getMode()}`,
    ];
    this.renderer.status(paint(plain(lines.join('\n')), 36, this.renderer.useColor));
    warnMissingKey(this);
    this.renderer.status('Enter send · Alt+Enter or \\ newline · / commands · @ files · Ctrl+C stop/exit');
  }

  onTrace(event: TraceEvent): void {
    if (event.type === 'FIBER_STEP') {
      this.currentStep = `${event.thoughtId ?? ''} step ${event.data?.step}/${event.data?.maxSteps}`;
    }
    if (event.type === 'TOOL_DISPATCH') this.currentTool = String(event.data?.toolName ?? event.summary);
    if (event.type === 'TOOL_DONE') this.currentTool = '';
    if (event.type === 'ENGINE_QUIESCENT' || event.type === 'ENGINE_STOPPED') {
      this.currentStep = '';
      this.currentTool = '';
    }
    this.dirty = true;
  }

  private status(): string {
    const config = this.session.getActiveConfig();
    const engine = this.session.engine;
    const label = engine.isQuiescent()
      ? '● Ready'
      : `${spinner[this.frame % spinner.length]} ⚡ ${engine.getStatus().activeThoughts} fibers · ${this.currentTool || this.currentStep || 'working'}`;
    const count = this.composer.buffer.split('\n').length;
    const indicator = count > 1 ? ` [${count} lines]` : '';
    return `${label}${indicator} │ ${config.providerName}/${config.model} [${config.reasoningEffort ?? 'default'}] │ ${this.session.policy.getMode()}`;
  }

  private erase(): string {
    const up = this.cursorRow ? `\x1b[${this.cursorRow}A` : '';
    return '\r' + up + '\x1b[J';
  }

  private render = (scrollback = ''): void => {
    if (this.closed) return;
    this.dirty = false;
    const width = Math.max(8, (this.output.columns || 80) - 1);
    const height = Math.max(3, (this.output.rows || 24) - 1);
    const color = this.renderer.useColor;
    const rows: string[] = [];
    if (this.partial) rows.push(clip(this.partial.slice(-width), width));
    else if (this.reasoning) {
      rows.push(paint(clip('💭 ' + this.reasoning.slice(4 - width), width), 2, color));
    }
    rows.push(paint(clip(this.status(), width), 36, color));
    const request = this.approvals[0]?.request;
    let row = rows.length;
    let column = 0;
    if (request) {
      const always = request.prefix ? `  [a] Always allow "${request.prefix}"` : '';
      const prompt = `Approve ${request.toolName}? [y] Allow once${always}  [n/Esc] Deny`;
      const compact = request.prefix ? '[y] Once  [a] Always  [n/Esc] Deny' : '[y] Once  [n/Esc] Deny';
      const label = prompt.length > width ? compact : prompt;
      rows.push(paint(clip(this.approvalInput || label, width), 33, color));
    } else {
      const popup = Math.min(6, this.choices.length, Math.max(0, height - rows.length - 1));
      const limit = Math.max(1, Math.min(8, height - rows.length - popup));
      const view = composerRows(this.composer, width, limit);
      row += view.row;
      column = view.column;
      rows.push(...view.lines);
      const start = Math.max(0, this.selection - popup + 1);
      for (const [i, item] of this.choices.slice(start, start + popup).entries()) {
        const selected = i + start === this.selection;
        rows.push(paint(clip((selected ? '› ' : '  ') + item.label, width), selected ? 7 : 2, color));
      }
    }

    // Only erase our own rows. Completed output goes through normal terminal scrolling.
    const padding = Math.max(0, this.renderedRows - rows.length - (scrollback.split('\n').length - 1));
    const up = rows.length - row - 1;
    this.output.write([
      '\x1b[?25l', this.erase(), scrollback, '\n'.repeat(padding), rows.join('\n'), '\r',
      up ? `\x1b[${up}A` : '',
      column ? `\x1b[${column}C` : '',
      request ? '' : '\x1b[?25h',
    ].join(''));
    this.renderedRows = rows.length;
    this.cursorRow = row;
  };

  private receive = (chunk: string): void => {
    const text = this.partial + chunk;
    const end = text.lastIndexOf('\n') + 1;
    this.partial = text.slice(end);
    if (end) this.render(text.slice(0, end));
    else this.dirty = true;
  };

  private showApproval(): void {
    this.approvalInput = '';
    const request = this.approvals[0]?.request;
    if (!request) {
      this.dirty = true;
      return;
    }
    if (request.kind === 'shell') {
      this.renderer.status('Run ' + plain(request.command ?? request.summary));
    } else {
      this.renderer.status(formatDiffCard({
        id: request.id,
        timestamp: Date.now(),
        toolName: request.kind === 'file_write' ? 'write_file' : 'edit_file',
        relPath: request.relPath ?? '',
        diffText: request.diffText ?? '',
        added: request.added ?? 0,
        removed: request.removed ?? 0,
      }, this.renderer.useColor));
    }
  }

  private approve = (request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalDecision> => {
    if (this.closed || signal?.aborted) return Promise.resolve('deny');
    return new Promise(resolve => {
      const abort = () => pending.finish('deny');
      const pending: PendingApproval = {
        request,
        finish: decision => {
          const index = this.approvals.indexOf(pending);
          if (index < 0) return;
          signal?.removeEventListener('abort', abort);
          this.approvals.splice(index, 1);
          resolve(decision);
          if (index === 0 && !this.closed) this.showApproval();
        },
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.approvals.push(pending);
      if (this.approvals.length === 1) this.showApproval();
    });
  };

  private refreshChoices(): void {
    const generation = ++this.generation;
    this.selection = 0;
    this.pendingTab = false;
    this.dirty = true;
    const { buffer, cursor } = this.composer;
    this.choices = completeSlashCommand(buffer).map(item => ({
      label: item.usage + '  ' + item.description,
      replacement: item.name + ' ',
      start: 0,
      end: buffer.length,
    }));
    const token = extractAtMentionToken(buffer, cursor);
    if (!token) return;
    void this.session.workspace.fuzzyMatchFiles(token.query).then(files => {
      if (generation !== this.generation) return;
      this.choices = files.map(file => ({
        label: file,
        replacement: formatFileMention(file) + (token.end === buffer.length ? ' ' : ''),
        start: token.start,
        end: token.end,
      }));
      if (this.pendingTab) this.acceptChoice();
      this.dirty = true;
    }).catch(() => {
      if (generation === this.generation) this.choices = [];
    });
  }

  private acceptChoice(): void {
    const item = this.choices[this.selection];
    if (!item) {
      this.pendingTab = true;
      return;
    }
    this.composer.applyCompletion(item.start, item.end, item.replacement);
    this.refreshChoices();
  }

  async send(text: string): Promise<void> {
    if (!text.trim() || this.closed) return;
    this.renderer.status(paint('› ' + plain(text), 1, this.renderer.useColor));
    try {
      if (!await handleSlashCommand(text.trim(), this) && !warnMissingKey(this)) {
        await this.session.submit(text);
      }
    } catch (error) {
      this.renderer.status(plain(String(error)));
    }
    this.dirty = true;
  }

  private interrupt = (): void => {
    const now = Date.now();
    const pending = this.approvals[0];
    if (pending) pending.finish('deny');
    else if (now - this.lastInterrupt < 1500) this.exit();
    else if (!this.session.engine.isQuiescent()) {
      this.session.stop('ctrl_c');
      this.renderer.status('Stopped current task.');
    } else if (this.composer.buffer || this.composer.pasting) {
      this.composer.clear();
      this.refreshChoices();
    } else this.exit();
    this.lastInterrupt = now;
  };

  private keypress = (value: string | undefined, key: Key): void => {
    if (this.closed) return;
    const state = this.composer;
    const name = key.name;
    if (name === 'paste-start') {
      this.discardPaste = this.approvals.length > 0;
      state.startPaste();
      return;
    }
    if (name === 'paste-end') {
      state.endPaste();
      this.discardPaste = false;
      this.refreshChoices();
      return;
    }
    if (state.pasting) {
      if (!this.discardPaste && value) state.insert(value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ''));
      return;
    }
    if (key.ctrl && name === 'c') {
      this.interrupt();
      return;
    }
    const approval = this.approvals[0];
    if (approval) {
      if (name === 'escape') {
        approval.finish('deny');
      } else if (this.approvalInput || value === '/') {
        if (name === 'return' || name === 'enter') {
          if (this.approvalInput === '/stop') {
            this.session.stop('user');
            for (const item of [...this.approvals]) item.finish('deny');
            this.renderer.status('Stopped current task.');
          }
          this.approvalInput = '';
        } else if (name === 'backspace') {
          this.approvalInput = this.approvalInput.slice(0, -1);
        } else if (value && this.approvalInput.length < 12) {
          this.approvalInput += plain(value);
        }
        this.dirty = true;
      } else if (name === 'y' || value === '1') approval.finish('allow_once');
      else if (name === 'a' || value === '2') approval.finish('allow_prefix');
      else if (name === 'n' || value === '3') approval.finish('deny');
      return;
    }
    if (key.ctrl && name === 'd' && !state.buffer) {
      this.exit();
      return;
    }
    if (name === 'return' || name === 'enter') {
      const slash = state.buffer[state.cursor - 1] === '\\';
      if (key.meta || slash) {
        if (slash && !key.meta) state.backspace();
        state.insert('\n');
      } else {
        state.lineBreak(value ?? '\r', Date.now());
        clearTimeout(this.enterTimer);
        this.enterTimer = setTimeout(() => {
          if (!state.waitingForEnter || state.pasting || this.approvals.length) return;
          const text = state.submit();
          this.refreshChoices();
          void this.send(text);
        }, 25);
      }
    } else if (name === 'tab') {
      this.acceptChoice();
      return;
    } else if (name === 'escape') {
      this.generation++;
      this.choices = [];
      this.dirty = true;
      return;
    } else if ((name === 'up' || name === 'down') && this.choices.length) {
      const count = this.choices.length;
      this.selection = (this.selection + (name === 'up' ? -1 : 1) + count) % count;
      this.dirty = true;
      return;
    } else if (name === 'left') state.left();
    else if (name === 'right') state.right();
    else if (name === 'home' || (key.ctrl && name === 'a')) state.home();
    else if (name === 'end' || (key.ctrl && name === 'e')) state.end();
    else if (name === 'backspace') state.backspace();
    else if (name === 'delete') state.delete();
    else if (name === 'up') state.historyUp();
    else if (name === 'down') state.historyDown();
    else if (value && !key.ctrl && !key.meta) state.insert(plain(value));
    this.refreshChoices();
  };

  exit = (): void => {
    this.closed = true;
    this.complete?.();
  };

  private resize = (): void => {
    this.render();
  };

  async run(prompt?: string): Promise<void> {
    const wasRaw = this.input.isRaw;
    const finished = new Promise<void>(resolve => {
      this.complete = resolve;
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      emitKeypressEvents(this.input);
      this.input.setRawMode(true);
      this.input.on('keypress', this.keypress);
      this.input.on('end', this.exit);
      this.input.resume();
      this.output.on('resize', this.resize);
      process.on('SIGINT', this.interrupt);
      process.on('SIGTERM', this.exit);
      this.output.write('\x1b[?2004h\x1b[999B\n');
      this.renderer.setSink(this.receive, text => {
        this.reasoning = text;
        this.dirty = true;
      });
      this.session.approvals.setHandler(this.approve);
      this.header();
      timer = setInterval(() => {
        this.frame++;
        if (this.dirty || (!this.session.engine.isQuiescent() && this.frame % 3 === 0)) this.render();
      }, 32);
      if (prompt) void this.send(prompt);
      await finished;
    } finally {
      this.closed = true;
      clearTimeout(this.enterTimer);
      clearInterval(timer);
      this.input.off('keypress', this.keypress);
      this.input.off('end', this.exit);
      this.output.off('resize', this.resize);
      process.off('SIGINT', this.interrupt);
      process.off('SIGTERM', this.exit);
      this.output.write(this.erase() + '\x1b[?2004l\x1b[?25h\x1b[0m');
      this.input.setRawMode(Boolean(wasRaw));
      this.input.pause();
      this.renderer.setSink();
      this.session.approvals.setHandler(undefined);
      for (const approval of [...this.approvals]) approval.finish('deny');
      this.session.dispose();
      await this.studio.close();
    }
  }
}
