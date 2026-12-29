import { waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MAX_MARKDOWN, type MarkdownOptions, markdownLine, showMarkdown } from "./markdown.ts";
import { eased, isTangled, renderMarkdown } from "./markdownNodes.ts";

function html(source: string, options: MarkdownOptions = {}): string {
  const element = document.createElement("div");
  const nodes = renderMarkdown(source, options);
  if (!nodes) throw new Error("shown as text");
  element.append(nodes);
  return element.innerHTML;
}
const link = (href: string, text: string) =>
  `<a href="${href}" target="_blank" rel="noopener noreferrer" title="${href}">${text}</a>`;

describe("renderMarkdown", () => {
  it("draws the usual marks", () => {
    expect(html("# One\n\n###### Six\n\n**b** *i* ~~s~~ `c`  \nnext")).toBe(
      "<h4>One</h4><h6>Six</h6><p><strong>b</strong> <em>i</em> <del>s</del> <code>c</code><br>next</p>",
    );
    expect(html("> q\n\n---\n\n```js\na <b>\n```")).toBe(
      "<blockquote><p>q</p></blockquote><hr><pre><code>a &lt;b&gt;</code></pre>",
    );
    expect(html("3. a\n4. b\n\n- [ ] task")).toBe(
      '<ol start="3"><li><p>a</p></li><li><p>b</p></li></ol><ul><li><p>[ ] task</p></li></ul>',
    );
    expect(html("- a\n\n- b")).toContain('<ul class="karta-markdown-loose">');
  });

  it("draws a table that scrolls by itself", () => {
    expect(html("|a|b|\n|-|-:|\n|1|**2**|")).toBe(
      '<div class="karta-markdown-table"><table><thead><tr><th scope="col">a</th>' +
        '<th style="text-align: right;" scope="col">b</th></tr></thead><tbody><tr><td>1</td>' +
        '<td style="text-align: right;"><strong>2</strong></td></tr></tbody></table></div>',
    );
  });

  it("opens web links in a new tab, by reference and bare ones too", () => {
    // The title is the real address, never the author's.
    expect(html('[a](https://example.org/x "https://bank.example/")')).toBe(
      `<p>${link("https://example.org/x", "a")}</p>`,
    );
    expect(html("[a][r] [r]\n\n[r]: http://example.org/1\n[r]: http://example.org/2")).toBe(
      `<p>${link("http://example.org/1", "a")} ${link("http://example.org/1", "r")}</p>` +
        "<p>[r]: http://example.org/2</p>",
    );
    expect(html("see https://example.org/a, www.example.org")).toBe(
      `<p>see ${link("https://example.org/a", "https://example.org/a")}, ${link("http://www.example.org/", "www.example.org")}</p>`,
    );
  });

  it.each([
    "[a](javascript:alert(1))",
    "[a](JaVaScRiPt:alert(1))",
    "[a](&#106;avascript:alert(1))",
    "[a](&#x6A;&#x61;vascript&colon;alert(1))",
    "[a](java&Tab;script:alert(1))",
    "[a](<java\tscript:alert(1)>)",
    "[a](data:text/html;base64,PHNjcmlwdD4=)",
    "[a](vbscript:msgbox(1))",
    "[a](//evil.example)",
    "[a](/admin)",
    "[a](https:evil.example)",
    "[a](mailto:me@example.org)",
    "[a][r]\n\n[r]: javascript:alert(1)",
  ])("shows only the text of %j", (source) => {
    expect(html(source)).toBe("<p>a</p>");
  });

  it("leads to this site only in a map's own texts, and to nothing dangerous there either", () => {
    const here = (source: string) => html(source, { linksHere: true });
    expect(here("[a](/m/storms)")).toBe(`<p>${link("/m/storms", "a")}</p>`);
    expect(here("[a][r]\n\n[r]: /explore")).toBe(`<p>${link("/explore", "a")}</p>`);
    // The same map with other filters: on this page.
    expect(here("[a](#filter=%7B%7D)")).toBe(
      '<p><a href="#filter=%7B%7D" title="#filter=%7B%7D">a</a></p>',
    );
    for (const address of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "&#106;avascript:alert(1)",
      "<java\tscript:alert(1)>",
      "data:text/html;base64,PHNjcmlwdD4=",
      "vbscript:msgbox(1)",
      "//evil.example",
      "/\\\\evil.example",
      "</\t/evil.example>",
      "/&Tab;/evil.example",
      "#top",
      "other",
      "../other",
    ]) {
      expect(here(`[a](${address})`), address).toBe("<p>a</p>");
    }
  });

  it("shows HTML as text wherever it is", () => {
    const evil = "<img src=x onerror=alert(1)>";
    const shown = "&lt;img src=x onerror=alert(1)&gt;";
    expect(html(evil)).toBe(shown);
    expect(html(`a ${evil}`)).toBe(`<p>a ${shown}</p>`);
    expect(html("<script>alert(1)</script>")).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html(`|a|\n|-|\n|${evil}|`)).toContain(`<td>${shown}</td>`);
    expect(html(`[${evil}](https://example.org/)`)).toContain(`>${shown}</a>`);
    const element = document.createElement("div");
    element.append(renderMarkdown(`[a](https://example.org/ '"><script>x</script>')`) ?? "");
    expect(element.querySelector("script")).toBeNull();
    expect(element.querySelector("a")?.title).toBe("https://example.org/");
  });

  it("makes a picture a link, never an image", () => {
    expect(html("![Old oak](https://example.org/a.jpg)")).toBe(
      `<p>${link("https://example.org/a.jpg", "Old oak")}</p>`,
    );
    expect(html("![][r]\n\n[r]: https://example.org/a.jpg")).toBe(
      `<p>${link("https://example.org/a.jpg", "Picture")}</p>`,
    );
    expect(html("![x](javascript:alert(1))")).toBe("<p>x</p>");
    // Links don't nest.
    expect(html("[![x](https://example.org/a.jpg)](https://example.org/)")).toBe(
      `<p>${link("https://example.org/", "x")}</p>`,
    );
    expect(html("[![x](https://example.org/a.jpg)](javascript:alert(1))")).toBe(
      `<p>${link("https://example.org/a.jpg", "x")}</p>`,
    );
  });

  it("keeps what is nested too deep as it was written", () => {
    const deep = Array.from({ length: 40 }, (_, i) => `${"  ".repeat(i)}- ${i}`).join("\n");
    const element = document.createElement("div");
    element.append(renderMarkdown(deep) ?? "");
    expect(element.querySelectorAll("li").length).toBeLessThan(20);
    expect(element.textContent).toContain("- 39");
    expect(html("\uFEFFa <b>")).toBe("<p>a &lt;b&gt;</p>");
  });

  const long = (part: string) => part.repeat(Math.ceil(MAX_MARKDOWN / part.length));
  it.each<[string, string]>([
    ["quotes", long(">")],
    ["quotes and spaces", long("> ")],
    ["quotes and lists", long("> - ")],
    ["numbered lists", long("1. ")],
    ["quotes, then many lines", `${">".repeat(100)}${long("a\n")}`],
    ["quotes just allowed, then many lines", `${"> ".repeat(9)}${long("abcd\n")}`],
    ["many deep quotes", long(`${">".repeat(9)}a\n\n`)],
    ["empty quotes", long(">\n\n")],
    ["quotes, as many as allowed", long("> abc\n\n")],
    ["headings by underline", long("a\n-\n")],
    ["brackets", long("[")],
    ["brackets closed", `${"[".repeat(1e4)}${"]".repeat(1e4)}`],
    ["pictures", long("![")],
    ["links in links", long("[a](")],
    ["stars", `${"*".repeat(1e4)}a${"*".repeat(9999)}`],
    ["runs of stars", long(`${"*".repeat(39)}a`)],
    ["stars opened, then closed", `${"*a **b ".repeat(1400)}${"c** d* ".repeat(1400)}`],
    ["as many stars as allowed", `${"*a **b ".repeat(620)}${"c** d* ".repeat(620)}`],
    ["marks mixed", long("*a _b ~~c ")],
    ["tildes", long("~a~~b")],
    ["backticks", long("`a``")],
    ["entities after an address", `http://a.example/${long("&a;")}`],
    ["many of those", long(`http://a.example/${"&a;".repeat(600)} `)],
    ["addresses", long("http://a.")],
    ["mail addresses", long("a@b.c ")],
    ["table rows", `|a|b|\n|-|-|\n${long("|a|b|\n")}`],
    ["table cells", `|${"a|".repeat(3000)}\n|${"-|".repeat(3000)}\n${long("|a")}`],
    [
      "one long definition, many uses",
      `[a]: http://a.example/${"x".repeat(9000)}\n\n${long("[a] ")}`,
    ],
    ["HTML", long("<a ")],
    ["HTML comments", long("[a]<!--")],
    ["pictures in pictures", `${"![".repeat(3300)}${"](a)".repeat(3300)}`],
    ["backslashes before a table's line", `${"\\".repeat(10_000)}${"|-|".repeat(3300)}`],
    ["backticks in many lines", long("a---\n` \\~~*`    ")],
    [
      "code that never ends",
      `${"``\\".repeat(900)}${"&a;# |-|".repeat(900)}${"](🌳|-|word ".repeat(900)}`,
    ],
    ["lists in lists", long("\n- - ")],
    ["one kind of mark after another", long("*_")],
    ["those in a line of marks", `${"*".repeat(1e4)}${long("***~~~~~~~")}`],
  ])("takes no seconds for %s", (_name, text) => {
    const source = text.slice(0, MAX_MARKDOWN);
    const element = document.createElement("div");
    const started = performance.now();
    const nodes = renderMarkdown(source);
    if (nodes) element.append(nodes);
    // Far more than it takes, for a busy machine.
    expect(performance.now() - started).toBeLessThan(2500);
  });
});

describe("what the parser is slow with", () => {
  it.each([
    ["words, then runs of stars", `${"a".repeat(10_000)}${`${"*".repeat(40)} `.repeat(243)}`],
    ["runs, then no word", `${"*".repeat(40)} `.repeat(487)],
    ["runs just short enough", `${"a".repeat(10_000)}${"****** ".repeat(1400)}`],
    ["spaces before no quote", " ".repeat(MAX_MARKDOWN)],
    ["nine quotes on each line", `${"> ".repeat(9)}\n`.repeat(1000)],
    ["digits", "1".repeat(MAX_MARKDOWN)],
    ["addresses just short enough", `${"http://".repeat(285)} `.repeat(10)],
    ["one word of addresses", "www.http://".repeat(1800)],
    ["marks and spaces", `${"* ".repeat(9999)}a`],
    ["tildes", `${"~".repeat(19_998)}a~`],
  ])("is found quickly in %s", (_name, source) => {
    const started = performance.now();
    isTangled(source);
    expect(eased(source)).toHaveLength(source.length);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it.each([
    ["nested pictures", `${"![".repeat(3300)}${"](a)".repeat(3300)}`],
    ["over 1,000 links", "[a](b)".repeat(1001)],
    ["backslashes", `${"\\".repeat(10_000)}${"|-|".repeat(3300)}`],
    ["ten quotes in one another", "> ".repeat(10)],
  ])("is left alone for %s", (_name, source) => {
    expect(isTangled(source)).toBe(true);
    expect(renderMarkdown(source)).toBeNull();
  });

  it("doesn't stop the rest from being drawn", () => {
    const line = "_".repeat(60);
    expect(html(`**Signed:** ${line}\n\n*b*`)).toBe(
      `<p><strong>Signed:</strong> ${line}</p><p><em>b</em></p>`,
    );
    expect(html(`Signed: \\${line}`)).toBe(`<p>Signed: ${line}</p>`);
    expect(html(`\`a ${line}\``)).toBe(`<p><code>a ${line}</code></p>`);
    expect(html(line)).toBe("<hr>");
    expect(html("~~~~~~~~ js\na\n~~~~~~~~")).toBe("<pre><code>a</code></pre>");
    const address = `https://example.org/www.a/${"x".repeat(3000)}/${line}`;
    expect(html(`**a** ${address}`)).toBe(`<p><strong>a</strong> ${address}</p>`);
    expect(html(`[a](${address})`)).toBe(`<p>${link(address, "a")}</p>`);
    const comments = "<!-- x --> ".repeat(60).trim();
    expect(html(`*b* ${comments}`)).toContain("<em>b</em> &lt;!-- x --&gt;");
    // Characters that stand in for others can't be told apart from the text's own.
    expect(renderMarkdown("\uE101 *a*")).toBeNull();
  });

  it("leaves a text with many escaped backticks as it is", () => {
    expect(isTangled("``\\".repeat(900))).toBe(true);
    expect(isTangled("a \\` b ".repeat(100))).toBe(false);
  });

  it("draws a table with code in two columns of 300 rows", () => {
    const table = `|a|b|\n|-|-|\n${"| `tree_name` | `text` |\n".repeat(300)}`;
    expect(renderMarkdown(table)?.querySelectorAll("code")).toHaveLength(600);
  });

  it("draws a long and busy text all the same", () => {
    const element = document.createElement("div");
    element.append(renderMarkdown("[a](https://example.org/)\n".repeat(500)) ?? "");
    expect(element.querySelectorAll("a")).toHaveLength(500);
    const rows = "| **Oak** | [a](https://example.org/) | - |\n".repeat(400);
    element.replaceChildren(renderMarkdown(`|a|b|c|\n|-|-|-|\n${rows}`) ?? "");
    expect(element.querySelectorAll("td strong")).toHaveLength(400);
  });
});

describe("a text that would vanish", () => {
  it("shows a definition that nothing uses", () => {
    expect(html("[Source]: https://a.example/report")).toBe(
      "<p>[Source]: https://a.example/report</p>",
    );
    expect(html("# A\n\n[Note]: ok")).toBe("<h4>A</h4><p>[Note]: ok</p>");
  });

  it("stays as it is when nothing else would show", () => {
    for (const source of ["#", "- ", "[](https://example.org/)", "```\n```"]) {
      expect(renderMarkdown(source)).toBeNull();
    }
    expect(html("***")).toBe("<hr>");
  });
});

describe("showMarkdown", () => {
  it("shows the text at first, then draws it and says so", async () => {
    const element = document.createElement("div");
    const changed = vi.fn();
    showMarkdown(element, "**a**", changed);
    expect(element.textContent).toBe("**a**");
    await waitFor(() => expect(element.innerHTML).toBe("<p><strong>a</strong></p>"));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(element).not.toHaveClass("karta-markdown-plain");
  });

  it("leaves the element alone once stopped, and long or tangled texts as they are", async () => {
    vi.resetModules();
    const fresh = await import("./markdown.ts");
    const stopped = document.createElement("div");
    fresh.showMarkdown(stopped, "**a**")();
    const long = document.createElement("div");
    fresh.showMarkdown(long, `**a** ${"x".repeat(MAX_MARKDOWN)}`);
    const tangled = document.createElement("div");
    fresh.showMarkdown(tangled, ">".repeat(500));
    const other = document.createElement("div");
    fresh.showMarkdown(other, "*b*");
    await waitFor(() => expect(other.querySelector("em")).not.toBeNull());
    expect(stopped.innerHTML).toBe("**a**");
    expect(long.children).toHaveLength(0);
    expect(tangled.textContent).toBe(">".repeat(500));
  });
});

describe("a description (D-201)", () => {
  it("keeps its line breaks", () => {
    expect(html("a\nb")).toBe("<p>a\nb</p>");
    expect(html("a\nb **c\nd**\n\n- e\n  f", { breaks: true })).toBe(
      "<p>a<br>b <strong>c<br>d</strong></p><ul><li><p>e<br>f</p></li></ul>",
    );
    expect(html("`a\nb`", { breaks: true })).toBe("<p><code>a\nb</code></p>");
  });

  it("doesn't need the parser when it has no marks", async () => {
    const plain = document.createElement("div");
    showMarkdown(plain, "Every park - with 3 ponds.\nAsk (Mr. X), 10:30!", undefined, {
      breaks: true,
    });
    const other = document.createElement("div");
    showMarkdown(other, "- one", undefined, { breaks: true });
    await waitFor(() => expect(other.querySelector("li")).not.toBeNull());
    expect(plain).toHaveClass("karta-markdown-plain");
    expect(plain.textContent).toBe("Every park - with 3 ponds.\nAsk (Mr. X), 10:30!");
  });
});

describe("markdownLine", () => {
  it.each([
    ["\n\n# Old **oak** #\n\nmore", "Old oak"],
    ["> - *planted* in __1890__", "planted in 1890"],
    ["1. first\n2. second", "first"],
    ["[The park](https://example.org/a_(b)) and ![a tree](x.jpg)", "The park and a tree"],
    ["see [this][1] <https://example.org/>", "see this https://example.org/"],
    ["snake_case_name and 2 * 3 * 4", "snake_case_name and 2 * 3 * 4"],
    ["\\*not\\* `a*b*c` ~~old~~ R&amp;D", "*not* a*b*c old R&D"],
    ["***\n---\n```js\ncode\n```", "code"],
    ["| a | b |\n|---|---|", "a | b"],
    ["[r]: https://example.org/\ntext\r\nmore", "text"],
    ["**bold *both* bold**", "bold both bold"],
    ["-5 °C, #12 and 3.5 m", "-5 °C, #12 and 3.5 m"],
    ["<b>x</b>", "<b>x</b>"],
    ["---", "---"],
    ["  ", ""],
  ])("%j", (source, line) => {
    expect(markdownLine(source)).toBe(line);
  });

  it("is quick for any text", () => {
    const parts = [
      "*",
      "* a",
      "[",
      "[a](",
      "`",
      "\n",
      " ",
      "_a",
      "\\",
      "| ",
      "&",
      "***a",
      "> ",
      "~~a*",
    ];
    const started = performance.now();
    for (const part of parts) markdownLine(part.repeat(1_000_000 / part.length));
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
