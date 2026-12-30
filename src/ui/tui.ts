import fs from 'node:fs';
import path from 'node:path';
import { attachmentPrompt, parseDroppedMediaPath } from '../media/media.js';
import { emitKeypressEvents } from 'node:readline';
import type { Key } from 'node:readline';
import type { TraceEvent } from 'flux-mind';
import type { AllmindSession } from '../agent.js';
import { ALLMIND_VERSION, parseDepthSetting, parseEffortSetting, type ApprovalDecision, type ApprovalRequest, type InspectorTab } from '../types.js';
import { completeSlashCommand, extractAtMentionToken, formatFileMention } from './completer.js';
import { ComposerState } from './composer.js';
import { attachmentLabel, handleSlashCommand, Studio, warnMissingKey } from './commands.js';
import { formatDiffCard, paint, plain } from './diff-view.js';
import { FluxInspectorState, formatDepthShort, formatEnginePulseStrip, renderInspectorDrawer } from './inspector.js';
import { TerminalRenderer } from './terminal.js';
import { formatLogoBanner, formatUserTurn } from './markdown.js';
import { formatCompactTokens, formatTelemetryStrip } from '../telemetry/format.js';
import { buildDepthPicker, buildEffortPicker, buildModePicker, buildModelPicker, buildModelPickerOptions, buildProviderPicker, buildResumePicker, SelectPicker, StepWizard } from './picker.js';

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
  private pasteBuffer = '';
  readonly inspector = new FluxInspectorState();
  private lastInspectorNodeId?: string;
  private lastInspectorBoardId?: string;
  private picker?: SelectPicker<unknown>;
  private pickerKind?: 'mode' | 'effort' | 'depth' | 'provider' | 'model' | 'resume';
  private wizard?: StepWizard;
  private wizardPaste?: string;

  constructor(
    readonly session: AllmindSession,
    readonly renderer = new TerminalRenderer(),
    readonly studio = new Studio(),
    private readonly input = process.stdin,
    private readonly output = process.stdout,
  ) {}

  private loadModelPickerOptions(forceRemote: boolean): void {
    const targetPicker = this.picker;
    if (!targetPicker || this.pickerKind !== 'model') return;
    if (forceRemote) {
      targetPicker.title = 'Model (\u6b63\u5728\u5237\u65b0\u8fdc\u7a0b\u6a21\u578b\u5217\u8868...)';
      this.dirty = true;
    }
    void this.session.getModelOptions({ forceRemote }).then(res => {
      if (this.closed || this.picker !== targetPicker || this.pickerKind !== 'model') return;
      const activeModel = this.session.getActiveConfig().model;
      const entries = res.models.map(item => ({
        id: item.id,
        ...(item.contextWindowTokens ? { description: `Ctx ${formatCompactTokens(item.contextWindowTokens)}` } : {}),
      }));
      const title = res.source === 'remote'
        ? `Model (\u5171 ${res.models.length} \u4e2a\u8fdc\u7a0b\u6a21\u578b \u00b7 \u8f93\u5165\u7b5b\u9009 \u00b7 Ctrl+R \u5237\u65b0)`
        : res.source === 'config'
          ? 'Model (\u672c\u5730\u914d\u7f6e \u00b7 \u8f93\u5165\u7b5b\u9009 \u00b7 Ctrl+R \u62c9\u53d6\u8fdc\u7a0b\u5217\u8868)'
          : `Model (\u8fdc\u7a0b\u83b7\u53d6\u5931\u8d25: ${res.error ?? 'offline'})`;
      targetPicker.setOptions(buildModelPickerOptions(entries, activeModel), title);
      this.dirty = true;
    }).catch(() => {
      if (this.closed || this.picker !== targetPicker || this.pickerKind !== 'model') return;
      targetPicker.title = 'Model (\u8fdc\u7a0b\u83b7\u53d6\u5931\u8d25)';
      this.dirty = true;
    });
  }

  private pickerOpen = (kind: 'mode' | 'effort' | 'depth' | 'provider' | 'model' | 'resume'): void => {
    this.pickerKind = kind;
    const config = this.session.getActiveConfig();
    if (kind === 'mode') this.picker = buildModePicker(this.session.policy.getMode());
    else if (kind === 'effort') this.picker = buildEffortPicker(config.reasoningEffort);
    else if (kind === 'depth') this.picker = buildDepthPicker(this.session.getDepth());
    else if (kind === 'provider') this.picker = buildProviderPicker(Object.values(this.session.configStore.load().providers), config.providerName);
    else if (kind === 'model') {
      const profile = this.session.configStore.load().providers[config.providerName];
      const configured = profile?.models?.length ? profile.models : [];
      if (configured.length) {
        this.picker = buildModelPicker(configured, config.model, 'Model (\u672c\u5730\u914d\u7f6e \u00b7 \u8f93\u5165\u7b5b\u9009 \u00b7 Ctrl+R \u62c9\u53d6\u8fdc\u7a0b\u5217\u8868)');
      } else {
        this.picker = buildModelPicker([config.model], config.model, 'Model (\u914d\u7f6e\u4e3a\u7a7a\uff0c\u6b63\u5728\u81ea\u52a8\u83b7\u53d6\u8fdc\u7a0b\u6a21\u578b\u5217\u8868...)');
        this.loadModelPickerOptions(false);
      }
    } else this.picker = buildResumePicker(this.session.listSessions());
    this.dirty = true;
  };

  private choosePicker(): void {
    const value = this.picker?.current()?.value;
    const kind = this.pickerKind;
    this.picker = undefined;
    this.pickerKind = undefined;
    if (value === undefined) return;
    if (value === '__custom__') { this.wizard = new StepWizard('Custom model', [{ key: 'model', label: 'Model name', placeholder: 'model-name' }]); return; }
    if (value === '__custom_effort__') {
      this.wizard = new StepWizard('Custom reasoning effort', [{ key: 'effort', label: 'Reasoning effort (e.g. max, minimal, auto)', placeholder: 'effort' }]);
      return;
    }
    if (value === '__custom_depth__') {
      this.wizard = new StepWizard('Custom depth budget', [{ key: 'depth', label: 'Per-turn energy (>= 10)', placeholder: '150' }]);
      return;
    }
    if (value === '__add__') {
      this.wizard = new StepWizard('Custom provider', [
        { key: 'name', label: 'Provider name' },
        { key: 'protocol', label: 'Protocol', choices: ['openai-responses', 'openai-chat', 'anthropic', 'gemini'].map(value => ({ value, label: value })) },
        { key: 'baseUrl', label: 'Base URL' }, { key: 'model', label: 'Default model' },
        { key: 'apiKeyOrEnv', label: 'API Key (\u76f4\u63a5\u7c98\u8d34 sk-... \u6216\u586b\u73af\u5883\u53d8\u91cf\u540d\u5982 OPENAI_API_KEY)' },
      ]);
      return;
    }
    try {
      if (typeof value !== 'string') return;
      if (kind === 'resume') {
        if (!this.session.engine.isQuiescent()) throw new Error('Use /stop before switching sessions.');
        this.session.resumeSession(value);
        this.renderer.reset();
        this.studio.attach(this.session);
        return;
      }
      if (kind === 'provider') {
        this.session.setProvider(value);
        return;
      }
      if (kind === 'model') {
        this.session.setModel(value);
        return;
      }
      if (kind === 'mode') {
        this.session.setMode(value as 'read-only' | 'ask' | 'workspace-write' | 'full-access');
        return;
      }
      if (kind === 'effort') {
        this.session.setReasoningEffort(parseEffortSetting(value));
        return;
      }
      if (kind === 'depth') {
        this.session.setDepth(parseDepthSetting(value)!);
        this.studio.attach(this.session);
        return;
      }
      if (['read-only', 'ask', 'workspace-write', 'full-access'].includes(value)) {
        this.session.setMode(value as 'read-only' | 'ask' | 'workspace-write' | 'full-access');
      } else {
        this.session.setReasoningEffort(parseEffortSetting(value));
      }
    } catch (error) { this.renderer.status(String(error)); }
    this.dirty = true;
  }

  private header(): void {
    const info = this.session.getWorkspaceInfo();
    const record = this.session.getSessionRecord();
    const config = this.session.getActiveConfig();
    const lines = [
      `ALLMIND v${ALLMIND_VERSION} | powered by flux-mind v3.0.0`,
      `Workspace  ${info.workspaceRoot} (${info.gitBranch ?? 'no branch'}, ${info.gitDirtyCount} dirty) | ${info.instructionFiles.length} instruction files`,
      `Session    ${record.id} (${record.title})`,
      `Model      ${config.providerName} / ${config.model} (${config.protocol} | effort:${config.reasoningEffort ?? 'off'})`,
      `Mode       ${this.session.policy.getMode()} | depth:${formatDepthShort(this.session.getDepth())}`,
    ];
    this.renderer.status(formatLogoBanner(process.stdout.columns ?? 80, this.renderer.useColor));
    this.renderer.status(paint(plain(lines.join('\n')), 36, this.renderer.useColor));
    warnMissingKey(this);
    this.renderer.status('Enter send | Alt+Enter newline | Alt+V paste | / commands | @ files | Ctrl+G inspector | Ctrl+T stats | Ctrl+C stop/exit');
  }

  onTrace(event: TraceEvent): void {
    if (event.type === 'THOUGHT_START') {
      const role = typeof event.data?.role === 'string' ? ` ${event.data.role}` : '';
      this.currentStep = `${event.thoughtId ?? ''}${role}`.trim();
    }
    if (event.type === 'TOOL_DISPATCH') this.currentTool = String(event.data?.toolName ?? event.summary);
    if (event.type === 'TOOL_DONE') this.currentTool = '';
    if (event.type === 'THOUGHT_DIE' || event.type === 'THOUGHT_KILL') this.currentStep = '';
    if (event.type === 'ENGINE_QUIESCENT' || event.type === 'ENGINE_STOPPED') {
      this.currentStep = '';
      this.currentTool = '';
    }
    this.dirty = true;
  }

  private status(): string {
    const config = this.session.getActiveConfig();
    const engine = this.session.engine;
    const depth = this.session.getDepth();
    const label = engine.isQuiescent()
      ? '\u25cf Ready'
      : `${spinner[this.frame % spinner.length]} \u26a1 ${this.currentTool || this.currentStep || 'working'}`;
    const pulse = formatEnginePulseStrip(this.session.getEngineSnapshot(), this.session.getGraphSnapshot(), depth);
    const strip = formatTelemetryStrip(this.session.getTelemetry(), this.renderer.useColor);
    const depthNote = depth !== 'unlimited' ? ` | depth:${formatDepthShort(depth)}` : '';
    return `${label} \u2502 ${pulse} \u2502 ${strip} \u2502 Ctrl+G\n\u2500\u2500 ${config.providerName}/${config.model} [${config.reasoningEffort ?? 'off'}] | ${this.session.policy.getMode()}${depthNote} \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500`;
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
    rows.push(...this.status().split('\n').map(line => paint(clip(line, width), 36, color)));
    if (this.inspector.open) {
      const maxRows = Math.max(6, Math.min(13, height - rows.length - 2));
      const rendered = renderInspectorDrawer({
        state: this.inspector,
        snapshot: this.session.getEngineSnapshot(),
        graph: this.session.getGraphSnapshot(),
        telemetry: this.session.getTelemetry(),
        depth: this.session.getDepth(),
        width,
        maxRows,
        useColor: color,
      });
      this.lastInspectorNodeId = rendered.selectedNodeId;
      this.lastInspectorBoardId = rendered.selectedBoardEntryId;
      rows.push(...rendered.text.split('\n'));
    }
    const request = this.approvals[0]?.request;
    let row = rows.length;
    let column = 0;
    if (request) {
      const always = request.prefix ? `  [a] Always allow "${request.prefix}"` : '';
      const prompt = `Approve ${request.toolName}? [y] Allow once${always}  [n/Esc] Deny`;
      const compact = request.prefix ? '[y] Once  [a] Always  [n/Esc] Deny' : '[y] Once  [n/Esc] Deny';
      const label = prompt.length > width ? compact : prompt;
      rows.push(paint(clip(this.approvalInput || label, width), 33, color));
    } else if (this.picker || this.wizard) {
      rows.push(...(this.picker?.renderRows(width, color) ?? this.wizard!.renderRows(width, color)));
    } else {
      const staged = this.session.getStagedAssets();
      if (staged.length) {
        const labels = staged.map((item, index) => `[${index + 1}] ${attachmentLabel(item)}`);
        rows.push(clip(`📎 ${labels.join('  ')}  · Alt+V paste · /attach clear`, width));
        row++;
      }
      const popup = Math.min(6, this.choices.length, Math.max(0, height - rows.length - 1));
      const limit = Math.max(1, Math.min(8, height - rows.length - popup));
      const view = composerRows(this.composer, width, limit);
      if (!this.composer.buffer && !this.choices.length) {
        view.lines[0] = `› ${paint('输入任务，@ 引用文件，/ 打开命令，Ctrl+G 打开检视面板，Ctrl+T 遥测', 2, color)}`;
      }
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
    const up = rows.length - row - 1;
    this.output.write([
      '\x1b[?25l', this.erase(), scrollback, rows.join('\n'), '\r',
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

  private async pasteClipboardImage(): Promise<void> {
    try {
      const { staged, reason } = await this.session.stageClipboardImage();
      this.renderer.status(plain(staged.length ? 'Attached ' + staged.map(attachmentLabel).join(', ') : reason ?? 'No clipboard attachment.'));
    } catch (error) {
      this.renderer.status(plain(String(error)));
    }
    this.dirty = true;
  }

  private async stageDroppedFile(file: string): Promise<void> {
    try {
      this.renderer.status(plain('Attached ' + attachmentLabel(await this.session.stageFile(file))));
    } catch (error) {
      this.renderer.status(plain(String(error)));
    }
    this.dirty = true;
  }

  async send(text: string): Promise<void> {
    const assets = this.session.getStagedAssets().map(info => info.asset);
    const labels = assets.map(asset => plain(asset.label ?? asset.id));
    if ((!text.trim() && !labels.length) || this.closed) return;
    const displayText = text.trim() ? text : attachmentPrompt(assets);
    if (!text.trimStart().startsWith('/')) this.renderer.status(formatUserTurn(displayText, [], this.renderer.useColor, labels));
    try {
      if (!await handleSlashCommand(text.trim(), {
        ...this,
        openPicker: this.pickerOpen,
        openInspector: (tab?: InspectorTab) => {
          if (tab) this.inspector.openTab(tab);
          else this.inspector.toggle();
          this.dirty = true;
        },
        toggleTelemetryDrawer: () => this.inspector.toggleTab('stats'),
      }) && !warnMissingKey(this)) {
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
      this.pasteBuffer = '';
      this.discardPaste = this.approvals.length > 0;
      if (this.wizard) { this.wizardPaste = ''; return; }
      state.startPaste();
      return;
    }
    if (name === 'paste-end') {
      if (this.wizard && this.wizardPaste !== undefined) {
        this.wizard.setInput(this.wizard.value() + this.wizardPaste);
        this.wizardPaste = undefined;
        this.dirty = true;
        return;
      }
      const dropped = !this.discardPaste && !state.buffer && parseDroppedMediaPath(this.pasteBuffer);
      const file = dropped && path.resolve(this.session.workspace.workspaceRoot, dropped);
      let regular = false;
      try {
        regular = !!file && fs.existsSync(file) && fs.statSync(file).isFile();
      } catch {
        // An inaccessible path is still valid text.
      }
      if (file && regular) void this.stageDroppedFile(file);
      else if (!this.discardPaste) state.insert(this.pasteBuffer.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ''));
      this.pasteBuffer = '';
      state.endPaste();
      this.discardPaste = false;
      this.refreshChoices();
      return;
    }
    if (state.pasting) {
      if (!this.discardPaste && value) this.pasteBuffer += value;
      return;
    }
    if (this.wizardPaste !== undefined) {
      if (value) this.wizardPaste += value.replace(/[\r\n]+/g, '');
      return;
    }
    if (key.ctrl && name === 'c') {
      this.interrupt();
      return;
    }
    if (key.ctrl && name === 'g') {
      this.inspector.toggle();
      this.dirty = true;
      return;
    }
    if (key.ctrl && name === 't') {
      this.inspector.toggleTab('stats');
      this.dirty = true;
      return;
    }
    if (key.meta && value && ['1', '2', '3', '4'].includes(value)) {
      const tabs: InspectorTab[] = ['topo', 'node', 'board', 'stats'];
      this.inspector.openTab(tabs[Number(value) - 1]!);
      this.dirty = true;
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
    if (this.picker) {
      if (key.ctrl && name === 'r' && this.pickerKind === 'model') {
        this.loadModelPickerOptions(true);
      } else if (name === 'escape') {
        if (this.picker.searchable && this.picker.getQuery()) this.picker.clearQuery();
        else { this.picker = undefined; this.pickerKind = undefined; }
      } else if (name === 'up') this.picker.moveUp();
      else if (name === 'down') this.picker.moveDown();
      else if (name === 'backspace' && this.picker.searchable) this.picker.backspace();
      else if (name === 'return' || name === 'enter') this.choosePicker();
      else if (this.picker.searchable && value && !key.ctrl && !key.meta) this.picker.typeChar(plain(value));
      this.dirty = true;
      return;
    }
    if (this.wizard) {
      const step = this.wizard.currentStep();
      if (name === 'escape') { this.wizard.cancel(); this.wizard = undefined; }
      else if (name === 'up') this.wizard.moveUp();
      else if (name === 'down') this.wizard.moveDown();
      else if (name === 'backspace') this.wizard.setInput(this.wizard.value().slice(0, -1));
      else if (name === 'return' || name === 'enter') {
        const result = this.wizard.submit();
        if (result) {
          this.wizard = undefined;
          try {
            if (result.model && Object.keys(result).length === 1) this.session.setModel(result.model);
            else if (result.effort && Object.keys(result).length === 1) this.session.setReasoningEffort(parseEffortSetting(result.effort));
            else if (result.depth && Object.keys(result).length === 1) {
              this.session.setDepth(parseDepthSetting(result.depth)!);
              this.studio.attach(this.session);
            }
            else if (result.name && result.protocol && result.baseUrl && result.model) {
              const credential = result.apiKeyOrEnv ?? '';
              const isEnvName = /^[A-Z][A-Z0-9_]{2,}$/.test(credential);
              this.session.upsertProvider({ name: result.name, protocol: result.protocol as 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini', baseUrl: result.baseUrl, defaultModel: result.model, ...(isEnvName ? { apiKeyEnv: credential } : credential ? { apiKey: credential } : {}) });
              this.session.setProvider(result.name);
            }
          } catch (error) {
            this.renderer.status(plain(error instanceof Error ? error.message : String(error)));
          }
        }
      } else if (!step?.choices && value && !key.ctrl && !key.meta) this.wizard.setInput(this.wizard.value() + value);
      this.dirty = true;
      return;
    }
    if (key.meta && name === 'v') {
      void this.pasteClipboardImage();
      return;
    }
    if (key.ctrl && name === 'd' && !state.buffer) {
      this.exit();
      return;
    }
    if (this.inspector.open && !state.buffer && !this.choices.length) {
      if (name === 'left') {
        this.inspector.prevTab();
        this.dirty = true;
        return;
      }
      if (name === 'right') {
        this.inspector.nextTab();
        this.dirty = true;
        return;
      }
      if (name === 'up') {
        this.inspector.moveUp();
        this.dirty = true;
        return;
      }
      if (name === 'down') {
        this.inspector.moveDown();
        this.dirty = true;
        return;
      }
      if ((name === 'return' || name === 'enter') && this.inspector.tab === 'topo' && this.lastInspectorNodeId) {
        this.inspector.selectedNodeId = this.lastInspectorNodeId;
        this.inspector.openTab('node');
        this.dirty = true;
        return;
      }
      if ((name === 'k' || value === 'K') && this.inspector.tab === 'topo' && this.lastInspectorNodeId) {
        const outcome = this.session.killThought(this.lastInspectorNodeId, 'cli_inspector_kill');
        this.renderer.status(plain(outcome.ok ? `Killed ${this.lastInspectorNodeId} (${outcome.status}).` : (outcome.error ?? 'Not running.')));
        this.dirty = true;
        return;
      }
      if ((name === 'delete' || (key.ctrl && name === 'x')) && this.inspector.tab === 'board' && this.lastInspectorBoardId) {
        const outcome = this.session.supersedeBlackboardEntry(this.lastInspectorBoardId, 'cli_inspector_surgery');
        if (!outcome.ok && outcome.error) this.renderer.status(plain(outcome.error));
        this.dirty = true;
        return;
      }
      if (name === 'escape') {
        this.inspector.open = false;
        this.dirty = true;
        return;
      }
    }
    if (name === 'return' || name === 'enter') {
      if (this.choices.length) {
        const choice = this.choices[this.selection];
        if (choice && !choice.label.startsWith('/')) { this.acceptChoice(); return; }
        if (choice && choice.label.startsWith('/') && state.buffer.trim() !== choice.replacement.trim()) {
          state.clear();
          state.insert(choice.replacement.trimEnd());
          this.refreshChoices();
          const commandText = state.submit();
          void this.send(commandText);
          return;
        }
      }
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
      this.session.telemetry.onUpdate(() => { this.dirty = true; });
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
