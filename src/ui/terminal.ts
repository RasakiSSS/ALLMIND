import type { Writable } from 'node:stream';
import type { FiberStreamEvent, SurfaceOutput, TraceEvent } from 'flux-mind';
import type { FileEditDiffRecord } from '../types.js';
import { formatDiffCard, formatToolDispatch, formatToolDone, paint, plain } from './diff-view.js';
import { renderMarkdown } from './markdown.js';

interface Preview {
  text: string;
  surface_preview: string;
  reasoning: string;
  step: number;
}

export class TerminalRenderer {
  private readonly previews = new Map<string, Preview>();
  private openLine?: string;
  private reasoningSink?: (text: string) => void;
  private sink?: (chunk: string) => void;
  readonly useColor: boolean;

  constructor(
    private readonly surfaceStream: Writable = process.stdout,
    private readonly traceStream: Writable = process.stdout,
    private verbose = false,
    public quiet = false,
    useColor = Boolean((traceStream as NodeJS.WriteStream).isTTY && !process.env.NO_COLOR),
  ) {
    this.useColor = useColor;
  }

  setSink(sink?: (chunk: string) => void, reasoning?: (text: string) => void): void {
    this.sink = sink;
    this.reasoningSink = reasoning;
  }

  toggleVerbose(): boolean {
    this.verbose = !this.verbose;
    return this.verbose;
  }

  setVerbose(value: boolean): void {
    this.verbose = value;
  }

  private write(stream: Writable, chunk: string): void {
    if (this.sink) this.sink(chunk);
    else stream.write(chunk);
  }

  private finishLine(): void {
    if (this.openLine !== undefined) this.write(this.surfaceStream, '\n');
    this.openLine = undefined;
  }

  private append(id: string, chunk: string): void {
    if (!chunk) return;
    if (this.openLine !== id) this.finishLine();
    this.write(this.surfaceStream, plain(chunk));
    this.openLine = chunk.endsWith('\n') ? undefined : id;
  }

  status(text: string): void {
    this.finishLine();
    this.write(this.traceStream, text + '\n');
  }

  reset(): void {
    this.finishLine();
    this.previews.clear();
    this.reasoningSink?.('');
  }

  onStream(event: FiberStreamEvent): void {
    const { thoughtId, kind, step, delta } = event;
    if (kind !== 'reasoning') this.reasoningSink?.('');
    if (kind === 'done') {
      if (this.openLine === thoughtId) this.finishLine();
      return;
    }
    let state = this.previews.get(thoughtId);
    if (!state || state.step !== step) {
      state = { text: '', surface_preview: '', reasoning: '', step };
      this.previews.set(thoughtId, state);
    }
    if (kind === 'reasoning') {
      if (this.quiet) return;
      if (this.reasoningSink) {
        state.reasoning = (state.reasoning + delta).slice(-160);
        this.reasoningSink(plain(state.reasoning));
        return;
      }
      if ((!state.reasoning || this.verbose) && state.reasoning.length < 240) {
        const snippet = plain(delta).trim().replace(/\s+/g, ' ').slice(0, 120);
        if (snippet) this.status(paint('💭 ' + snippet, 2, this.useColor));
      }
      state.reasoning += delta.slice(0, Math.max(0, 240 - state.reasoning.length));
      return;
    }
    const other = kind === 'text' ? state.surface_preview : state.text;
    const previous = state[kind];
    state[kind] += delta;
    if (other && other.startsWith(state[kind])) return;
    const overlap = state[kind].startsWith(other) ? other.length : 0;
    this.append(thoughtId, state[kind].slice(Math.max(previous.length, overlap)));
  }

  onSurface(output: SurfaceOutput): void {
    const { thoughtId, message } = output;
    const state = this.previews.get(thoughtId);
    const streamed = [state?.surface_preview, state?.text]
      .filter((text): text is string => Boolean(text))
      .map(text => message.startsWith(text) ? text : text.trimEnd())
      .filter(text => message.startsWith(text))
      .sort((a, b) => b.length - a.length)[0] ?? '';
    if (!streamed && this.openLine === thoughtId) this.finishLine();
    if (!streamed) {
      this.finishLine();
      this.write(this.surfaceStream, renderMarkdown(message, this.useColor) + '\n');
      this.openLine = undefined;
      this.previews.delete(thoughtId);
      return;
    }
    this.append(thoughtId, message.slice(streamed.length));
    if (this.openLine === thoughtId) this.finishLine();
    this.previews.delete(thoughtId);
  }

  onFileDiff(record: FileEditDiffRecord): void {
    if (!this.quiet) this.status(formatDiffCard(record, this.useColor));
  }

  onTrace(event: TraceEvent): void {
    if (event.type === 'ENGINE_QUIESCENT' || event.type === 'ENGINE_STOPPED') this.reset();
    if (this.quiet) return;
    const data = event.data ?? {};
    const name = String(data.toolName ?? event.summary);
    switch (event.type) {
      case 'TOOL_DISPATCH':
        this.status(formatToolDispatch(name, (data.args ?? {}) as Record<string, unknown>, this.useColor));
        break;
      case 'TOOL_DONE':
        this.status(formatToolDone(
          name,
          data.ok !== false,
          Number(data.durationMs ?? 0),
          this.useColor,
          typeof data.dedupMode === 'string' ? data.dedupMode : undefined,
        ));
        break;
      case 'TOOL_BLOCKED_STALE_WRITE':
        this.status('⚠ Stale write blocked by epoch guard');
        break;
      case 'THOUGHT_ERROR':
        this.status(paint('✗ ' + plain(event.summary), 31, this.useColor));
        break;
      default:
        if (this.verbose) this.status(paint(event.type + ' ' + plain(event.summary), 2, this.useColor));
    }
  }

  surface(output: SurfaceOutput): void {
    this.onSurface(output);
  }

  trace(event: TraceEvent): void {
    this.onTrace(event);
  }
}
