import { applyCompletion } from './completer.js';

export class ComposerState {
  buffer = '';
  cursor = 0;
  private readonly history: string[] = [];
  private position = 0;
  private draft = '';
  private paste?: string;
  private lastBreak = -Infinity;
  private pendingBreak = false;
  private lastWasCR = false;

  get pasting(): boolean {
    return this.paste !== undefined;
  }

  get waitingForEnter(): boolean {
    return this.pendingBreak;
  }

  private replace(value: string): void {
    this.buffer = value;
    this.cursor = value.length;
  }

  insert(text: string): void {
    if (this.pasting) {
      this.paste += text;
      return;
    }
    this.flushBreak();
    this.applyCompletion(this.cursor, this.cursor, text.replace(/\r\n?/g, '\n'));
  }

  applyCompletion(start: number, end: number, replacement: string): void {
    this.buffer = applyCompletion(this.buffer, start, end, replacement);
    this.cursor = start + replacement.length;
  }

  startPaste(): void {
    this.paste = '';
  }

  endPaste(): void {
    const text = this.paste;
    this.paste = undefined;
    if (text) this.insert(text);
  }

  // A following character within the grace period turns Enter into a pasted line break.
  lineBreak(sequence: string, now: number): void {
    const rapid = now - this.lastBreak < 25;
    if (rapid && this.lastWasCR && sequence === '\n') {
      this.lastWasCR = false;
      this.flushBreak();
      return;
    }
    this.lastBreak = now;
    this.lastWasCR = sequence === '\r';
    this.flushBreak();
    this.pendingBreak = true;
    if (rapid) this.flushBreak();
  }

  flushBreak(): void {
    if (!this.pendingBreak) return;
    this.pendingBreak = false;
    this.applyCompletion(this.cursor, this.cursor, '\n');
  }

  left(): void {
    if (!this.cursor) return;
    this.cursor--;
    if (this.cursor && /[\uDC00-\uDFFF]/.test(this.buffer[this.cursor]!)) this.cursor--;
  }

  right(): void {
    if (this.cursor < this.buffer.length) this.cursor += this.buffer.codePointAt(this.cursor)! > 0xffff ? 2 : 1;
  }

  home(): void {
    this.cursor = this.buffer.slice(0, this.cursor).lastIndexOf('\n') + 1;
  }

  end(): void {
    const next = this.buffer.indexOf('\n', this.cursor);
    this.cursor = next < 0 ? this.buffer.length : next;
  }

  backspace(): void {
    const end = this.cursor;
    this.left();
    this.applyCompletion(this.cursor, end, '');
  }

  delete(): void {
    const start = this.cursor;
    this.right();
    this.applyCompletion(start, this.cursor, '');
  }

  historyUp(): void {
    if (!this.position) return;
    if (this.position === this.history.length) this.draft = this.buffer;
    this.replace(this.history[--this.position]!);
  }

  historyDown(): void {
    if (this.position === this.history.length) return;
    this.replace(this.history[++this.position] ?? this.draft);
  }

  clear(): void {
    this.replace('');
    this.draft = '';
    this.position = this.history.length;
    this.pendingBreak = false;
    this.lastBreak = -Infinity;
    this.paste = undefined;
  }

  submit(): string {
    const text = this.buffer;
    if (text.trim() && this.history.at(-1) !== text) {
      this.history.push(text);
      if (this.history.length > 200) this.history.shift();
    }
    this.clear();
    return text;
  }
}
