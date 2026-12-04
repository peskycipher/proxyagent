import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "@/components/chat/markdown";

/** Render a message the way the transcript does, and read what a user sees. */
const render = (content: string) =>
  renderToStaticMarkup(createElement(Markdown, { content }));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("assistant message markdown", () => {
  it("renders emphasis instead of the asterisks", () => {
    const html = render("This is **bold** and *italic*.");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<em>italic</em>");
    // The raw markers must not survive as text.
    expect(text(html)).not.toContain("**");
  });

  it("renders a fenced code block as code, not as backticks", () => {
    const html = render("Before\n\n```js\nconst a = 1;\n```\n\nAfter");
    expect(html).toContain("<pre>");
    // Highlighting splits the line into spans, so compare the text without
    // markup rather than the raw HTML.
    expect(html.replace(/<[^>]+>/g, "")).toContain("const a = 1;");
    expect(text(html)).not.toContain("```");
  });

  it("renders inline code and keeps its content literal", () => {
    const html = render("Use `npm test` to run.");
    expect(html).toContain("<code>npm test</code>");
  });

  it("renders lists as list elements", () => {
    const html = render("- one\n- two\n- three");
    expect(html).toContain("<ul>");
    expect((html.match(/<li>/g) ?? []).length).toBe(3);
  });

  it("renders headings", () => {
    expect(render("## Section title")).toContain("<h2>Section title</h2>");
  });

  it("renders a table from GFM", () => {
    const html = render("| a | b |\n| --- | --- |\n| 1 | 2 |");
    expect(html).toContain("<table>");
    expect(html).toContain("<th>a</th>");
    expect(html).toContain("<td>1</td>");
  });

  it("keeps a bare URL and a markdown link as clickable links", () => {
    const html = render("See [the docs](https://example.com/a) or https://example.org/b");
    expect(html).toContain('href="https://example.com/a"');
    expect(html).toContain('href="https://example.org/b"');
  });

  it("opens links away from the app without leaking the opener", () => {
    const html = render("[x](https://example.com)");
    expect(html).toContain('target="_blank"');
    expect(html).toContain("noopener");
    expect(html).toContain("noreferrer");
  });
});

describe("safety", () => {
  it("does not turn raw HTML into markup", () => {
    // The renderer builds elements from an AST and never assigns innerHTML, so
    // an HTML tag in model output is displayed as text, not executed.
    const html = render('<script>alert(1)</script> and <img src=x onerror=alert(1)>');
    // No live element and no live attribute. The characters survive escaped,
    // which is the correct outcome: the user sees what the model wrote.
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img");
    // The visible text is the literal source, entity-encoded once.
    expect(html).toContain("&lt;/script&gt;");
  });

  it("refuses a javascript: link", () => {
    // react-markdown's defaultUrlTransform allows only http(s), irc(s), mailto
    // and xmpp, so this cannot become a live link.
    const html = render("[click me](javascript:alert(1))");
    expect(html).not.toContain("javascript:");
  });

  it("refuses a data: URL in an image", () => {
    const html = render("![x](data:text/html,<script>alert(1)</script>)");
    expect(html).not.toContain("src=\"data:text/html");
  });
});

describe("code block highlighting", () => {
  it("marks tokens in a fenced block whose language is known", () => {
    const html = render("```js\nconst answer = 42;\n```");
    // The highlighter attaches class names to spans; the text stays intact.
    expect(html).toContain("hljs-keyword");
    expect(html).toContain("hljs-number");
    expect(html.replace(/<[^>]+>/g, "")).toContain("const answer = 42;");
  });

  it("leaves an unlabelled block plain instead of guessing", () => {
    const html = render("```\nplain words here\n```");
    expect(html).not.toContain("hljs-");
    expect(text(html)).toContain("plain words here");
  });

  it("does not let an unknown language break the message", () => {
    const html = render("```notalanguage\nstill readable\n```");
    expect(text(html)).toContain("still readable");
  });
});
