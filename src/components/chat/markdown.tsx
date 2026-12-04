"use client";

import { memo, useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";

/**
 * Assistant message content, rendered as markdown.
 *
 * Safety comes from the renderer's shape, not from filtering. `react-markdown`
 * parses to an AST and builds React elements from it; it never assigns
 * `innerHTML`, so raw HTML in model output is dropped rather than sanitised
 * afterwards. Link and image URLs pass its `defaultUrlTransform`, which allows
 * only `https?`, `ircs?`, `mailto`, and `xmpp`, so a `javascript:` or `data:`
 * URL cannot become a live link.
 *
 * Syntax highlighting runs as a rehype plugin over the same AST, so the
 * highlighter's own HTML never touches the DOM either: it only attaches
 * `hljs-*` class names to spans React builds. A fenced block with no language
 * is left plain (`detect: false`) because guessing on short snippets is wrong
 * more often than it is useful.
 *
 * Performance: tokens arrive one at a time and each append re-renders the
 * bubble, so parsing runs once per *new* content string via `useMemo`, and the
 * component is memoised on `content`. During a stream that is one parse per
 * token, which is the floor without incremental parsing; after the stream ends
 * the memo holds and re-renders cost nothing.
 */
function MarkdownImpl({ content }: { content: string }) {
  const document = useMemo(
    () => (
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: false }]]}
        components={{
          // Links open away from the app and never leak the referrer or the
          // opener, which for a chat transcript is the safe default.
          a: ({ children, href }) => (
            <a href={href} target="_blank" rel="noopener noreferrer nofollow">
              {children}
            </a>
          ),
          // Tables and code blocks can be wider than the bubble; let them
          // scroll instead of stretching the transcript column.
          table: ({ children }) => (
            <div className="md-scroll">
              <table>{children}</table>
            </div>
          ),
          pre: ({ children }) => (
            <div className="md-scroll">
              <pre>{children}</pre>
            </div>
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    ),
    [content],
  );

  // The wrapper carries the styling hook. `.msg-bubble` keeps `pre-wrap` for
  // user text; `.md` turns it back off so rendered blocks own their spacing.
  return <div className="md">{document}</div>;
}

export const Markdown = memo(MarkdownImpl);
