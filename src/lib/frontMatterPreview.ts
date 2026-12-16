import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { frontMatter } from "./frontMatter";

const toggleProperties = StateEffect.define<boolean>();

class PropertiesButton extends WidgetType {
  constructor(readonly expanded: boolean) {
    super();
  }
  eq(other: PropertiesButton) {
    return this.expanded === other.expanded;
  }
  toDOM(view: EditorView) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "md-properties-toggle";
    button.textContent = "文档属性";
    button.setAttribute("aria-expanded", String(this.expanded));
    button.addEventListener("click", () => {
      const info = view.state.field(frontMatterPreview).info;
      if (!info) return;
      view.dispatch({
        effects: toggleProperties.of(!this.expanded),
        selection: { anchor: this.expanded ? info.body : view.state.doc.line(2).from },
      });
    });
    return button;
  }
}

function preview(info: ReturnType<typeof frontMatter>, expanded: boolean) {
  if (!info) return { info, expanded: false, decorations: Decoration.none };
  const widget = new PropertiesButton(expanded);
  const range = expanded
    ? Decoration.widget({ widget, block: true, side: -1 }).range(0)
    : Decoration.replace({ widget, block: true }).range(0, info.end);
  return { info, expanded, decorations: Decoration.set([range]) };
}

export const frontMatterPreview = StateField.define<ReturnType<typeof preview>>({
  create(state) {
    return preview(frontMatter(state.doc.toString()), false);
  },
  update(value, tr) {
    const toggle = tr.effects.find((e) => e.is(toggleProperties));
    if (!toggle && !tr.docChanged && !tr.selection) return value;
    const info = tr.docChanged ? frontMatter(tr.newDoc.toString()) : value.info;
    const head = tr.newSelection.main.head;
    const expanded = toggle?.value ?? (value.expanded || Boolean(info && head > 0 && head < info.end));
    if (info === value.info && expanded === value.expanded) return value;
    return preview(info, expanded);
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});
