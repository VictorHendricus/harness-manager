import { useEffect, useRef } from "react";
import { EditorView, basicSetup } from "codemirror";
import { EditorState, type Extension } from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";
import { MergeView } from "@codemirror/merge";
import { oneDark } from "@codemirror/theme-one-dark";

const prefersDark = () => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;

function baseExtensions(readOnly: boolean): Extension[] {
  return [
    basicSetup,
    markdown(),
    EditorView.lineWrapping,
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    ...(prefersDark() ? [oneDark] : []),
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
    return () => view.destroy();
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
    return () => view.destroy();
  }, [props.left, props.right]);
  return <div className="code diff" ref={host} />;
}
