import { useEffect, useRef } from "react";
import { EditorView, basicSetup } from "codemirror";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";
import { MergeView } from "@codemirror/merge";
import { oneDark } from "@codemirror/theme-one-dark";

const theme = new Compartment();
const colors = () => document.documentElement.dataset.theme === "dark" ? oneDark : [];

function watchTheme(...views: EditorView[]) {
  const observer = new MutationObserver(() => {
    for (const view of views) view.dispatch({ effects: theme.reconfigure(colors()) });
  });
  observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}

function baseExtensions(readOnly: boolean): Extension[] {
  return [
    basicSetup,
    markdown(),
    EditorView.lineWrapping,
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    theme.of(colors()),
  ];
}

/** Uncontrolled editor; remount (via `key`) to load a different document. */
export function CodeEditor(props: {
  initial: string;
  readOnly?: boolean;
  autoFocus?: boolean;
  onChange?: (value: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const onChange = useRef(props.onChange);
  onChange.current = props.onChange;

  useEffect(() => {
    const view = new EditorView({
      parent: host.current!,
      doc: props.initial,
      extensions: [
        ...baseExtensions(!!props.readOnly),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) onChange.current?.(u.state.doc.toString());
        }),
      ],
    });
    if (props.autoFocus) view.focus();
    const stop = watchTheme(view);
    return () => { stop(); view.destroy(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <div className="code" ref={host} />;
}

/** Side-by-side diff of two documents (read-only). */
export function DiffView(props: { left: string; right: string }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const view = new MergeView({
      parent: host.current!,
      a: { doc: props.left, extensions: baseExtensions(true) },
      b: { doc: props.right, extensions: baseExtensions(true) },
      collapseUnchanged: { margin: 3, minSize: 6 },
      gutter: true,
    });
    const stop = watchTheme(view.a, view.b);
    return () => { stop(); view.destroy(); };
  }, [props.left, props.right]);
  return <div className="code diff" ref={host} />;
}
