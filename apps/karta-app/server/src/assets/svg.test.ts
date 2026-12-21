import { describe, expect, it } from "vitest";
import { checkSvg, MAX_SVG_BYTES } from "./svg.js";

const enc = (s: string) => new TextEncoder().encode(s);
const svg = (inner: string, attrs = "") =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24" ${attrs}>${inner}</svg>`;
const check = (s: string) => checkSvg(enc(s));
const reason = (s: string) => {
  const r = check(s);
  return r.ok ? "ok" : r.reason;
};

describe("checkSvg (D-063)", () => {
  it.each([
    ["a plain icon", svg('<path d="M0 0h24v24H0z" fill="#f00"/>')],
    ["an XML declaration", `<?xml version="1.0" encoding="UTF-8"?>\n${svg("<circle r='4'/>")}`],
    ["a UTF-8 BOM", `\uFEFF${svg("<circle r='4'/>")}`],
    ["comments", svg("<!-- drawn by hand --><rect width='1' height='1'/>")],
    [
      "local references",
      svg(
        '<defs><linearGradient id="g"><stop offset="0"/></linearGradient><path id="p" d="M0 0"/></defs>' +
          '<use href="#p"/><use xlink:href="#p"/><rect fill="url(#g)" style="fill: url( \'#g\' )" width="2" height="2"/>',
      ),
    ],
    ["a <style> with local url()", svg("<style>.a { fill: url(#g); stroke: red }</style>")],
    ["a <style> in CDATA", svg("<style><![CDATA[ .a > .b { fill: red } ]]></style>")],
    [
      "Inkscape metadata",
      svg(
        '<sodipodi:namedview xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" id="nv"/><metadata><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></metadata>',
        'xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" inkscape:version="1.0"',
      ),
    ],
    ["predefined entities and char refs", svg("<text>&lt;a&gt; &amp; &#169; &#x263A;</text>")],
    ["an animation of a colour", svg('<rect><animate attributeName="fill" to="red"/></rect>')],
    ["an attribute named like 'one'", svg('<rect data-x="1"/>')],
  ])("accepts %s", (_, text) => {
    expect(check(text)).toEqual({ ok: true });
  });

  it.each([
    ["an empty file", "", /empty/],
    ["whitespace only", "   ", /no <svg>|not well-formed/],
    ["plain text", "hello", /not well-formed/],
    ["truncated XML", '<svg xmlns="http://www.w3.org/2000/svg"><path', /not well-formed/],
    ["mismatched tags", svg("<g></rect>"), /not well-formed/],
    ["two roots", `${svg("")}${svg("")}`, /not well-formed/],
    ["an HTML root", "<html><body/></html>", /root element must be <svg/],
    ["an svg root without the namespace", "<svg><path d='M0 0'/></svg>", /root element/],
    ["an svg root in another namespace", '<svg xmlns="urn:x"/>', /root element/],
    ["a script", svg("<script>alert(1)</script>"), /<script>/],
    ["a script in upper case", svg("<SCRIPT>alert(1)</SCRIPT>"), /<SCRIPT>/],
    [
      "a prefixed script",
      `<s:svg xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></s:svg>`,
      /<s:script>/,
    ],
    [
      "an XHTML script",
      svg('<h:script xmlns:h="http://www.w3.org/1999/xhtml">alert(1)</h:script>'),
      /<h:script>/,
    ],
    ["an XHTML element", svg('<h:div xmlns:h="http://www.w3.org/1999/xhtml"/>'), /HTML elements/],
    ["foreignObject", svg("<foreignObject><div/></foreignObject>"), /foreignObject/],
    ["an SVG Tiny handler", svg('<handler type="application/ecmascript">x</handler>'), /handler/],
    ["an image", svg('<image href="#a"/>'), /<image>/],
    ["an iframe", svg("<iframe/>"), /<iframe>/],
    ["an onload attribute", svg("", 'onload="alert(1)"'), /onload/],
    ["an ONCLICK attribute", svg('<rect ONCLICK="x()"/>'), /ONCLICK/],
    ["a namespaced on* attribute", svg('<rect xmlns:e="urn:e" e:onfocus="x()"/>'), /onfocus/],
    ["an external href", svg('<use href="https://evil.example/a.svg#x"/>'), /refers outside/],
    ["an external xlink:href", svg('<use xlink:href="other.svg#x"/>'), /xlink:href/],
    ["a javascript: link", svg('<a href="javascript:alert(1)"><rect/></a>'), /refers outside/],
    ["a data: link", svg('<use href="data:image/svg+xml;base64,AAAA"/>'), /refers outside/],
    ["an empty href", svg('<use href=""/>'), /refers outside/],
    ["xml:base", svg("", 'xml:base="https://evil.example/"'), /xml:base/],
    [
      "an animation that rewrites a link",
      svg('<a href="#x"><set attributeName="href" to="javascript:alert(1)"/></a>'),
      /may not animate href/,
    ],
    [
      "an animation of xlink:href",
      svg('<a xlink:href="#x"><animate attributeName="xlink:href" values="javascript:x"/></a>'),
      /may not animate/,
    ],
    [
      "a DOCTYPE",
      `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">${svg("")}`,
      /DOCTYPE/,
    ],
    [
      "an entity expansion bomb",
      `<!DOCTYPE svg [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;">]>${svg("<text>&b;</text>")}`,
      /DOCTYPE/,
    ],
    [
      "an external entity",
      `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>${svg("<text>&x;</text>")}`,
      /DOCTYPE/,
    ],
    ["an undeclared entity", svg("<text>&nbsp;</text>"), /not well-formed/],
    [
      "an xml-stylesheet instruction",
      `<?xml-stylesheet href="https://evil.example/a.css"?>${svg("")}`,
      /xml-stylesheet/,
    ],
    [
      "a UTF-16 declaration",
      `<?xml version="1.0" encoding="UTF-16"?>${svg("")}`,
      /encoding UTF-16/,
    ],
    [
      "an external url() in a style attribute",
      svg('<rect style="fill:url(https://x/a)"/>'),
      /url\(/,
    ],
    ["a quoted external url()", svg(`<rect style="fill:url('//x/a.svg#g')"/>`), /url\(/],
    ["an upper-case URL()", svg('<rect style="fill:URL(http://x)"/>'), /url\(/i],
    ["an external url() in fill", svg('<rect fill="url(http://x/a.svg#g)"/>'), /fill on <rect>/],
    ["an external url() in filter", svg('<rect filter="url(a.svg#f)"/>'), /filter/],
    ["an unterminated url(", svg('<rect style="fill:url(#a"/>'), /unterminated/],
    ["@import in <style>", svg('<style>@import "https://x/a.css";</style>'), /@import/],
    ["@import hidden by a comment", svg("<style>@im/**/port url(x)</style>"), /url\(|@import/],
    ["CSS escapes", svg("<style>.a { fill: \\75 rl(http://x) }</style>"), /CSS escapes/],
    ["image-set()", svg("<rect style=\"fill: image-set('a.png' 1x)\"/>"), /image\(\)/],
    [
      "-webkit-image-set()",
      svg("<style>.a{background:-webkit-image-set('a.png' 1x)}</style>"),
      /image/,
    ],
    ["an external url() in <style>", svg("<style>.a{fill:url(https://x/y)}</style>"), /url\(/],
    [
      "an external url() in <style> CDATA",
      svg("<style><![CDATA[@font-face{src:url(https://x/f.woff)}]]></style>"),
      /url\(/,
    ],
    ["deep nesting", svg(`${"<g>".repeat(100)}${"</g>".repeat(100)}`), /nested/],
    ["invalid UTF-8", "", /UTF-8/],
  ])("refuses %s", (name, text, expected) => {
    const bytes = name === "invalid UTF-8" ? new Uint8Array([0x3c, 0xff, 0xfe, 0x3e]) : enc(text);
    const result = checkSvg(bytes);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(expected);
  });

  it("refuses files over 256 KB before parsing", () => {
    const big = svg(`<!--${"x".repeat(MAX_SVG_BYTES)}-->`);
    expect(reason(big)).toMatch(/larger than 256 KB/);
  });

  it("keeps reasons short", () => {
    const r = reason(svg(`<use href="https://evil.example/${"a".repeat(500)}"/>`));
    expect(r.length).toBeLessThan(200);
  });
});
