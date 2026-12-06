import { useMemo } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";

/** Strip a leading YAML frontmatter block. */
export function stripFrontmatter(src: string) {
  const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n?/.exec(src);
  return m ? src.slice(m[0].length) : src;
}

export function Markdown({ source }: { source: string }) {
  const html = useMemo(
    () => DOMPurify.sanitize(marked.parse(stripFrontmatter(source), { async: false }) as string),
    [source],
  );
  return <div className="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}
