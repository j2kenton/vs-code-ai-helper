import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseChatMarkdownV1, type ChatBlockV1, type ChatInlineV1 } from "../utils/chatMarkdownV1";

const line = (text: string): readonly ChatInlineV1[] => {
  const blocks = parseChatMarkdownV1(text);
  assert.equal(blocks.length, 1);
  const [block] = blocks;
  assert.equal(block!.t, "p");
  return (block as Extract<ChatBlockV1, { t: "p" }>).c;
};
const p = (...c: ChatInlineV1[]): ChatBlockV1 => ({ t: "p", c });

void describe("chat message formatting", () => {
  void it("reads bold, italic and code inside a line", () => {
    assert.deepEqual(line("**bold**, *it* and `a**b`."), [
      { t: "b", c: ["bold"] },
      ", ",
      { t: "i", c: ["it"] },
      " and ",
      { t: "code", text: "a**b" },
      ".",
    ]);
    assert.deepEqual(line("***both*** **use `x**y` now**"), [
      { t: "b", c: [{ t: "i", c: ["both"] }] },
      " ",
      { t: "b", c: ["use ", { t: "code", text: "x**y" }, " now"] },
    ]);
  });

  void it("leaves paths, globs, sums, identifiers and unclosed marks as written", () => {
    for (const text of [
      "src/**/*.ts, foo/** and **/*.js",
      "2**3 and 4**5, 2 * 3 * 4",
      "*args, **kwargs",
      "SELECT *, count(*) /* all */",
      "__init__ calls _private_ in foo_bar",
      "**never closed and `neither",
      "a * ** *** b",
      "Pass (*args, **kwargs) through",
      "The *ptr and *q are null",
      "**/node_modules/** and **/dist/**",
      "**/*.ts, **/review",
      "C:\\logs\\*.txt and C:\\tmp\\*",
    ]) {
      assert.deepEqual(line(text), [text]);
    }
  });

  void it("pairs stars with the nearest ones, and reads a bold command, folder or plural", () => {
    assert.deepEqual(line("Pass (*args, **kwargs) and *always* await"), ["Pass (*args, **kwargs) and ", { t: "i", c: ["always"] }, " await"]);
    assert.deepEqual(line("**src/utils/** has helpers. **Run:** **/review** the **PR**s"), [
      { t: "b", c: ["src/utils/"] },
      " has helpers. ",
      { t: "b", c: ["Run:"] },
      " ",
      { t: "b", c: ["/review"] },
      " the ",
      { t: "b", c: ["PR"] },
      "s",
    ]);
  });

  void it("reads a note wrapped in underscores, as Ensemble writes them", () => {
    assert.deepEqual(line("_Updated `task.md`._"), [{ t: "i", c: ["Updated ", { t: "code", text: "task.md" }, "."] }]);
  });

  void it("shows a link's address and never loads a picture", () => {
    assert.deepEqual(line("[the docs](https://example.com/a) ![pic](https://example.com/p.png)"), [
      "the docs (https://example.com/a) pic (https://example.com/p.png)",
    ]);
    assert.deepEqual(line("[https://example.com](https://example.com)"), ["https://example.com"]);
    assert.deepEqual(line("<b onclick=x>hi</b>"), ["<b onclick=x>hi</b>"]);
  });

  void it("keeps line breaks inside a paragraph", () => {
    assert.deepEqual(parseChatMarkdownV1("one\r\ntwo\n\nthree"), [p("one\ntwo"), p("three")]);
  });

  void it("reads nested lists, tick boxes and the numbers a list was written with", () => {
    assert.deepEqual(parseChatMarkdownV1("- a\n  - b\n- [x] done\n- [ ] open"), [
      {
        t: "list",
        numbers: null,
        items: [[p("a"), { t: "list", numbers: null, items: [[p("b")]] }], [p("☑ done")], [p("☐ open")]],
      },
    ]);
    assert.deepEqual(parseChatMarkdownV1("2. two\n\n   more\n\n5. five\nafter\n\nend"), [
      { t: "list", numbers: [2, 5], items: [[p("two"), p("more")], [p("five\nafter")]] },
      p("end"),
    ]);
    assert.deepEqual(parseChatMarkdownV1("It was made in\n1987. Then it grew."), [p("It was made in\n1987. Then it grew.")]);
  });

  void it("reads code blocks, also inside a list and when never closed", () => {
    assert.deepEqual(parseChatMarkdownV1("```ts\n**a**\n\n  b\n```\nafter"), [{ t: "code", text: "**a**\n\n  b" }, p("after")]);
    assert.deepEqual(parseChatMarkdownV1("1. run\n   ```sh\n   ls\n     -l\n   ```"), [
      { t: "list", numbers: [1], items: [[p("run"), { t: "code", text: "ls\n  -l" }]] },
    ]);
    assert.deepEqual(parseChatMarkdownV1("- x\n  ```py\n  a\n\n\n  b\n  ```"), [
      { t: "list", numbers: null, items: [[p("x"), { t: "code", text: "a\n\n\nb" }]] },
    ]);
    for (const [first, title] of [["ts src/a.ts", "src/a.ts"], ["12:20:src/app.ts", "12:20:src/app.ts"], ["src/a.ts", "src/a.ts"]]) {
      assert.deepEqual(parseChatMarkdownV1(`\`\`\`${first}\nx\n\`\`\``), [{ t: "code", text: "x", title }]);
    }
    assert.deepEqual(parseChatMarkdownV1("```\nstill going"), [{ t: "code", text: "still going" }]);
  });

  void it("reads headings, quotes, rules and tables", () => {
    assert.deepEqual(parseChatMarkdownV1("## Learn C# ##\ntext\n---\n> quoted\n> - item"), [
      { t: "h", level: 2, c: ["Learn C#"] },
      p("text"),
      { t: "hr" },
      { t: "quote", c: [p("quoted"), { t: "list", numbers: null, items: [[p("item")]] }] },
    ]);
    assert.deepEqual(parseChatMarkdownV1("| a | b |\n|---|:-:|\n| `x|y` | **z** |\nafter"), [
      { t: "table", head: [["a"], ["b"]], rows: [[[{ t: "code", text: "x|y" }], [{ t: "b", c: ["z"] }]]] },
      p("after"),
    ]);
    assert.deepEqual(parseChatMarkdownV1("#1234 is fixed"), [p("#1234 is fixed")]);
  });

  void it("stays quick on long text built to be slow", () => {
    const started = Date.now();
    for (const text of ["*a ".repeat(50000), "[a](".repeat(30000), `# ${" ".repeat(100000)}x${" ".repeat(100000)}#x`, "> ".repeat(5000)]) {
      parseChatMarkdownV1(text);
    }
    assert.ok(Date.now() - started < 3000);
  });
});
