import { BoxRenderable, RGBA, TextRenderable, type CliRenderer } from '@opentui/core';
import { truncateTerminalLine } from '../text/terminalText';
import type { TuiArtifactLink } from './artifactLinks';

const PAGE_ROWS = 5;

/** Mouse is only active in the footer picker; terminal scrollback stays native. */
export class ArtifactPicker {
  readonly frame: BoxRenderable;
  private readonly rows: TextRenderable[];
  private readonly choices: TuiArtifactLink[] = [];
  private selected = 0;
  private previousMouse = false;

  constructor(
    private readonly renderer: CliRenderer,
    private readonly onSelect: (item: TuiArtifactLink) => void,
  ) {
    this.frame = new BoxRenderable(renderer, {
      id: 'artifact-picker', position: 'absolute', top: 0, left: 0,
      width: '100%', height: '100%', zIndex: 10, visible: false,
      border: true, title: ' Attachments ', paddingLeft: 1, paddingRight: 1,
      backgroundColor: RGBA.defaultBackground(),
    });
    this.rows = Array.from({ length: PAGE_ROWS }, (_, index) => {
      const row = new TextRenderable(renderer, {
        id: `attachment-choice-${index}`, content: '', width: '100%', height: 1, wrapMode: 'none',
        onMouseDown: event => {
          if (!this.open || event.button !== 0) return;
          const item = this.choices[this.pageStart() + index];
          if (item) this.choose(item);
        },
      });
      this.frame.add(row);
      return row;
    });
  }

  get open() { return this.frame.visible; }

  show(items: readonly TuiArtifactLink[]) {
    if (this.open || !items.length) return;
    this.choices.splice(0, this.choices.length, ...items);
    this.selected = 0;
    this.previousMouse = this.renderer.useMouse;
    this.frame.visible = true;
    this.renderer.useMouse = true;
    this.render();
  }

  close() {
    if (!this.open) return;
    this.frame.visible = false;
    this.renderer.useMouse = this.previousMouse;
    this.choices.length = 0;
  }

  handleKey(name: string) {
    switch (name) {
      case 'escape': this.close(); return;
      case 'return': {
        const item = this.choices[this.selected];
        if (item) this.choose(item);
        return;
      }
      case 'up': this.selected -= 1; break;
      case 'down': this.selected += 1; break;
      case 'pageup': this.selected -= PAGE_ROWS; break;
      case 'pagedown': this.selected += PAGE_ROWS; break;
      default: return;
    }
    this.selected = Math.max(0, Math.min(this.choices.length - 1, this.selected));
    this.render();
  }

  render() {
    const start = this.pageStart();
    this.frame.bottomTitle = ` ${this.selected + 1}/${this.choices.length} · Click / Enter to download · Esc `;
    const labelCounts = new Map<string, number>();
    for (const item of this.choices) labelCounts.set(item.label, (labelCounts.get(item.label) ?? 0) + 1);
    this.rows.forEach((row, index) => {
      const position = start + index;
      const item = this.choices[position];
      row.visible = Boolean(item);
      if (!item) return;
      const suffix = labelCounts.get(item.label)! > 1 ? ` (${position + 1})` : '';
      row.fg = position === this.selected ? '#69c0c8' : '#d3dce5';
      row.content = truncateTerminalLine(`${position === this.selected ? '›' : ' '} ${item.label}${suffix}`, Math.max(1, this.renderer.width - 4));
    });
  }

  private pageStart() { return Math.floor(this.selected / PAGE_ROWS) * PAGE_ROWS; }

  private choose(item: TuiArtifactLink) {
    this.close();
    this.onSelect(item);
  }
}
