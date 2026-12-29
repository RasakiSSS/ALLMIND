import type { DepthSetting, EffortLevel, ProviderProfile, PermissionMode, SessionSummary } from '../types.js';

export interface PickerOption<T = string> { value: T; label: string; description?: string; active?: boolean }
export interface PickerPromptStep { key: string; label: string; placeholder?: string; defaultValue?: string; choices?: PickerOption<string>[] }

export class SelectPicker<T = string> {
  selectedIndex: number;
  query = '';
  constructor(
    public title: string,
    public options: PickerOption<T>[],
    readonly hint?: string,
    readonly searchable = false,
  ) {
    this.selectedIndex = Math.max(0, options.findIndex(option => option.active));
  }
  filteredOptions(): PickerOption<T>[] {
    if (!this.searchable || !this.query) return this.options.slice();
    const custom = this.options.filter(option => option.value === '__custom__');
    const matches = this.options.filter(option => option.value !== '__custom__'
      && `${option.label} ${option.description ?? ''}`.toLowerCase().includes(this.query.toLowerCase()));
    return [...matches, ...custom];
  }
  setOptions(options: PickerOption<T>[], title?: string): void {
    this.options = options;
    if (title !== undefined) this.title = title;
    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, this.filteredOptions().length - 1));
  }
  typeChar(char: string): void { if (this.searchable) { this.query += char; this.selectedIndex = 0; } }
  backspace(): void { if (this.searchable && this.query) { this.query = this.query.slice(0, -1); this.selectedIndex = 0; } }
  clearQuery(): void { this.query = ''; this.selectedIndex = 0; }
  getQuery(): string { return this.query; }
  moveUp(): void {
    const count = this.filteredOptions().length;
    if (count) this.selectedIndex = (this.selectedIndex - 1 + count) % count;
  }
  moveDown(): void {
    const count = this.filteredOptions().length;
    if (count) this.selectedIndex = (this.selectedIndex + 1) % count;
  }
  current(): PickerOption<T> | undefined { return this.filteredOptions()[this.selectedIndex]; }
  renderRows(width: number, useColor: boolean, maxVisible = 7): string[] {
    const rows = [this.title];
    if (this.searchable) rows.push(`Filter: ${this.query}`);
    const options = this.filteredOptions();
    const start = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxVisible / 2), options.length - maxVisible));
    for (const [offset, option] of options.slice(start, start + maxVisible).entries()) {
      const index = start + offset;
      const selected = index === this.selectedIndex;
      const prefix = `${selected ? '›' : ' '} ${option.active ? '●' : ' '} `;
      let row = `${prefix}${option.label}${option.description ? `  ${option.description}` : ''}`;
      row = [...row].slice(0, Math.max(0, width)).join('');
      rows.push(useColor && selected ? `\x1b[1;96m${row}\x1b[0m` : row);
    }
    if (this.hint) rows.push(this.hint);
    rows.push(this.searchable
      ? '\u8f93\u5165\u7b5b\u9009 \u00b7 \u2191/\u2193 \u9009\u62e9 \u00b7 Ctrl+R \u5237\u65b0\u8fdc\u7a0b\u5217\u8868 \u00b7 Enter \u786e\u8ba4 \u00b7 Esc \u53d6\u6d88'
      : '\u2191/\u2193 \u9009\u62e9 \u00b7 Enter \u786e\u8ba4 \u00b7 Esc \u53d6\u6d88');
    return rows;
  }
}

export class StepWizard {
  private index = 0;
  private values: Record<string, string> = {};
  private input = '';
  private selected = 0;
  private cancelled = false;
  constructor(readonly title: string, readonly steps: PickerPromptStep[]) {}
  currentStep(): PickerPromptStep | undefined { return this.steps[this.index]; }
  value(): string { return this.input || this.currentStep()?.defaultValue || ''; }
  setInput(value: string): void { this.input = value; }
  moveUp(): void { const choices = this.currentStep()?.choices; if (choices?.length) this.selected = (this.selected - 1 + choices.length) % choices.length; }
  moveDown(): void { const choices = this.currentStep()?.choices; if (choices?.length) this.selected = (this.selected + 1) % choices.length; }
  cancel(): null { this.cancelled = true; return null; }
  submit(value = this.value()): Record<string, string> | null {
    if (this.cancelled) return null;
    const step = this.currentStep();
    if (!step) return { ...this.values };
    this.values[step.key] = step.choices?.[this.selected]?.value ?? value;
    this.index++;
    this.input = '';
    this.selected = 0;
    return this.index >= this.steps.length ? { ...this.values } : null;
  }
  renderRows(width: number, useColor: boolean): string[] {
    const step = this.currentStep();
    if (!step) return [this.title];
    const rows = [this.title, step.label];
    if (step.choices) rows.push(...step.choices.map((choice, index) => `${index === this.selected ? '› ' : '  '}${choice.label}`));
    else rows.push(`${this.input || step.defaultValue || step.placeholder || ''}`);
    rows.push('\u2191/\u2193 \u9009\u62e9 \u00b7 Enter \u786e\u8ba4 \u00b7 Esc \u53d6\u6d88');
    return rows.map(row => [...row].slice(0, width).join('')).map((row, i) => useColor && i === 0 ? `\x1b[1;96m${row}\x1b[0m` : row);
  }
}

export function buildModePicker(currentMode: PermissionMode): SelectPicker<PermissionMode> {
  const values: [PermissionMode, string][] = [
    ['read-only', '只读 · Read Only (仅读取与安全只读命令)'],
    ['ask', '请求人工审查 · Ask for Approval (每次修改与命令均需确认)'],
    ['workspace-write', '工作区内修改 · Approve for Me (工作区内自动，越界/高危需确认)'],
    ['full-access', '完全权限 · Full Access (放开工作区外限制，全部免审)'],
  ];
  return new SelectPicker(
    'Permissions',
    values.map(([value, description]) => ({
      value,
      label: value.padEnd(15),
      description,
      active: value === currentMode,
    })),
  );
}
export function buildEffortPicker(currentEffort?: EffortLevel): SelectPicker<string> {
  const presets = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
  const activeKey = currentEffort ?? 'off';
  const options: PickerOption<string>[] = presets.map(value => ({
    value,
    label: value,
    active: value === activeKey,
  }));
  if (currentEffort && !presets.includes(currentEffort)) {
    options.push({ value: currentEffort, label: `${currentEffort} (custom)`, active: true });
  }
  options.push({
    value: '__custom_effort__',
    label: 'More reasoning...',
    description: '\u81ea\u5b9a\u4e49\u586b\u5199\u601d\u8003\u7b49\u7ea7',
  });
  return new SelectPicker('Reasoning effort', options);
}
export function buildDepthPicker(currentDepth?: DepthSetting): SelectPicker<string> {
  const active = currentDepth === undefined ? 'unlimited' : String(currentDepth);
  const presets: Array<[string, string]> = [
    ['unlimited', '不限 · Unlimited (默认，按 maxRelayDepth=128 限深)'],
    ['quick', '快速 · Quick (30 能量)'],
    ['standard', '标准 · Standard (100 能量)'],
    ['deep', '深度 · Deep (250 能量)'],
    ['long', '长任务 · Long (400 能量)'],
  ];
  const options: PickerOption<string>[] = presets.map(([value, description]) => ({
    value,
    label: value.padEnd(10),
    description,
    active: value === active,
  }));
  if (typeof currentDepth === 'number') {
    options.push({
      value: String(currentDepth),
      label: `${currentDepth} (custom)`,
      description: '当前自定义单轮能量预算',
      active: true,
    });
  }
  options.push({
    value: '__custom_depth__',
    label: 'Custom energy...',
    description: '自定义输入单轮能量整数 (>= 10)',
  });
  return new SelectPicker('Depth budget', options);
}
export function buildProviderPicker(profiles: ProviderProfile[], activeName: string): SelectPicker<string> {
  return new SelectPicker('Provider', [...profiles.map(profile => ({ value: profile.name, label: profile.name, description: `${profile.protocol} · ${profile.defaultModel}`, active: profile.name === activeName })),
    { value: '__add__', label: '+ \u65b0\u589e / \u4fee\u6539\u81ea\u5b9a\u4e49\u4f9b\u5e94\u5546...', description: '\u4ea4\u4e92\u5f0f\u5411\u5bfc\u914d\u7f6e\u534f\u8bae\u3001\u5730\u5740\u3001\u6a21\u578b\u4e0e\u5bc6\u94a5\u73af\u5883\u53d8\u91cf' }]);
}
export function buildModelPickerOptions(
  models: ReadonlyArray<string | { id: string; description?: string }>,
  activeModel: string,
): PickerOption<string>[] {
  const seen = new Set<string>();
  const items: PickerOption<string>[] = [];
  for (const entry of models) {
    const id = typeof entry === 'string' ? entry : entry.id;
    const description = typeof entry === 'string' ? undefined : entry.description;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    items.push({ value: id, label: id, ...(description ? { description } : {}), active: id === activeModel });
  }
  if (activeModel && !seen.has(activeModel)) {
    items.unshift({ value: activeModel, label: activeModel, active: true });
  }
  items.push({ value: '__custom__', label: '+ \u8f93\u5165\u81ea\u5b9a\u4e49\u6a21\u578b\u540d...' });
  return items;
}
export function buildModelPicker(
  profileOrModels: ProviderProfile | ReadonlyArray<string | { id: string; description?: string }>,
  activeModel: string,
  title = 'Model',
): SelectPicker<string> {
  const list = Array.isArray(profileOrModels) ? profileOrModels : (profileOrModels as ProviderProfile).models ?? [];
  return new SelectPicker(title, buildModelPickerOptions(list, activeModel), undefined, true);
}
export function buildResumePicker(sessions: SessionSummary[]): SelectPicker<string> {
  return new SelectPicker('Resume session', [...sessions.slice().sort((a, b) => b.updatedAt - a.updatedAt).map(item => ({ value: item.id, label: `${item.title} · ${item.id}`, description: `${item.provider}/${item.model} · ${item.turnCount} turns` }))]);
}
