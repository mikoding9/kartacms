import { describe, expect, it } from "vitest";
import { layerLinks } from "../routes/catalogue.js";
import { Keywords, normalizeKeywords } from "./keywords.js";
import {
  escapeHtml,
  headTags,
  injectHead,
  injectOpening,
  openingHtml,
  robotsTxt,
  sitemapXml,
  summary,
  viewerPages,
} from "./pages.js";
import { plainText } from "./plain.js";
import { escapeLike } from "./service.js";
import {
  CATALOGUE_DEFAULT,
  type CatalogueChanges,
  type CatalogueSetting,
  catalogueLook,
  parseCatalogueSetting,
  showsImage,
} from "./settings.js";
import { checkThumbnail, matchesType, thumbnailType } from "./thumbnails.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const WEBP = new Uint8Array([...Buffer.from("RIFF"), 1, 2, 3, 4, ...Buffer.from("WEBPVP8 ")]);

const failure = (f: () => unknown) => {
  try {
    f();
    return "no error";
  } catch (e) {
    const err = e as { status?: number; code?: string };
    return `${err.status} ${err.code}`;
  }
};

describe("keywords (D-122)", () => {
  it("trims, drops empty ones and duplicates without regard to case", () => {
    expect(normalizeKeywords([" Parks ", "", "  ", "parks", "Trees", "PARKS", "trees "])).toEqual([
      "Parks",
      "Trees",
    ]);
  });

  it("allows 20 keywords of 50 characters, after normalizing", () => {
    const twenty = Array.from({ length: 20 }, (_, i) => `k${i}`);
    expect(Keywords.parse([...twenty, "K0", " "])).toEqual(twenty);
    expect(Keywords.safeParse([...twenty, "k20"]).success).toBe(false);
    expect(Keywords.parse([`  ${"a".repeat(50)}  `])).toEqual(["a".repeat(50)]);
    expect(Keywords.safeParse(["a".repeat(51)]).success).toBe(false);
    expect(Keywords.safeParse("parks").success).toBe(false);
    expect(Keywords.safeParse([1]).success).toBe(false);
  });
});

describe("thumbnail checks (D-123)", () => {
  it("knows the three types by their first bytes", () => {
    expect(matchesType(PNG, "image/png")).toBe(true);
    expect(matchesType(JPEG, "image/jpeg")).toBe(true);
    expect(matchesType(WEBP, "image/webp")).toBe(true);
    expect(matchesType(PNG, "image/jpeg")).toBe(false);
    expect(matchesType(JPEG, "image/webp")).toBe(false);
    expect(matchesType(new Uint8Array(), "image/png")).toBe(false);
    expect(thumbnailType("Image/PNG; charset=binary")).toBe("image/png");
    expect(thumbnailType("image/gif")).toBeUndefined();
  });

  it("refuses another type, mismatched bytes and more than 512 KiB", () => {
    expect(checkThumbnail("image/png", PNG)).toEqual({ type: "image/png" });
    expect(failure(() => checkThumbnail("image/gif", PNG))).toBe("400 invalid_image");
    expect(failure(() => checkThumbnail(undefined, PNG))).toBe("400 invalid_image");
    expect(failure(() => checkThumbnail("image/png", JPEG))).toBe("400 invalid_image");
    expect(failure(() => checkThumbnail("image/svg+xml", PNG))).toBe("400 invalid_image");
    const big = new Uint8Array(512 * 1024 + 1);
    big.set(PNG);
    expect(failure(() => checkThumbnail("image/png", big))).toBe("413 file_too_large");
    expect(failure(() => checkThumbnail("image/png", big.subarray(0, 512 * 1024)))).toBe(
      "no error",
    );
  });
});

describe("the setting", () => {
  it("reads a stored value leniently, off by default", () => {
    expect(parseCatalogueSetting(undefined)).toEqual(CATALOGUE_DEFAULT);
    expect(parseCatalogueSetting({ enabled: "yes", title: "  ", intro: 3 })).toEqual(
      CATALOGUE_DEFAULT,
    );
    expect(parseCatalogueSetting({ enabled: true, title: "Open data" })).toEqual({
      ...CATALOGUE_DEFAULT,
      enabled: true,
      title: "Open data",
    });
  });

  it("escapes LIKE wildcards in search words", () => {
    expect(escapeLike("50%_a\\b")).toBe("50\\%\\_a\\\\b");
  });
});

describe("head tags (D-124)", () => {
  const APP = "https://maps.example.test";

  it("escapes everything, with the image and canonical as absolute URLs", () => {
    const head = headTags(
      {
        title: `<script>alert("x")</script> & 'co'`,
        description: `A "quoted" <b>map</b>`,
        path: "/m/parks",
        image: "/pub/thumbnails/abc",
        index: true,
      },
      APP,
    );
    expect(head).not.toContain("<script>");
    expect(head).toContain(
      "<title>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;co&#39;</title>",
    );
    expect(head).toContain(
      '<meta name="description" content="A &quot;quoted&quot; &lt;b&gt;map&lt;/b&gt;" />',
    );
    expect(head).toContain('<meta property="og:type" content="website" />');
    expect(head).toContain(
      '<meta property="og:url" content="https://maps.example.test/m/parks" />',
    );
    expect(head).toContain(
      '<meta property="og:image" content="https://maps.example.test/pub/thumbnails/abc" />',
    );
    expect(head).toContain('<meta name="twitter:card" content="summary_large_image" />');
    expect(head).toContain('<link rel="canonical" href="https://maps.example.test/m/parks" />');
    expect(head).not.toContain("noindex");
  });

  it("has a summary card without an image, and noindex unless indexed", () => {
    const head = headTags({ title: "T", description: "D", path: "/explore", index: false }, APP);
    expect(head).toContain('<meta name="twitter:card" content="summary" />');
    expect(head).not.toContain("og:image");
    expect(head).toContain('<meta name="robots" content="noindex" />');
  });

  it("shortens descriptions to one line of 300 characters", () => {
    expect(summary("a\n\n  b")).toBe("a b");
    expect(summary("x".repeat(400))).toHaveLength(300);
  });

  it("replaces the marker and the page's own title", () => {
    const page = "<html><head>\n<title>Map</title>\n<!--karta:head-->\n</head><body></body></html>";
    const out = injectHead(page, "<title>New $& $1</title>");
    expect(out).toContain("<title>New $& $1</title>");
    expect(out).not.toContain("<title>Map</title>");
    expect(out).not.toContain("karta:head");
    // Without a marker, the tags go at the end of the head.
    expect(injectHead("<head><title>Map</title></head>", "<x>")).toBe("<head>  <x>\n  </head>");
  });

  it("escapes text for HTML", () => {
    expect(escapeHtml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&#39;");
  });
});

describe("viewer pages (D-124)", () => {
  const pages = (enabled: boolean, look: CatalogueChanges = {}) =>
    viewerPages({
      publicAppUrl: "https://maps.example.test/",
      settings: {
        catalogue: async () =>
          ({
            ...CATALOGUE_DEFAULT,
            enabled,
            title: enabled ? "Open <data>" : null,
            ...look,
          }) as CatalogueSetting,
      },
      catalogue: {
        mapPage: async (slug) =>
          slug === "parks" || slug === "visitors"
            ? {
                title: "Parks",
                description: null,
                thumbnailId: "t1",
                listed: slug === "parks",
                background: null,
              }
            : undefined,
        layerPage: async (slug) =>
          slug === "trees"
            ? { title: "Trees", description: "All trees", thumbnailId: null }
            : undefined,
        sitemap: async () => [],
      },
    });

  it("opens a map's page with its title, and a private one without a word of it", async () => {
    expect((await pages(true)("/m/parks")).opening).toContain(">Parks</p>");
    const hidden = (await pages(true)("/m/secret")).opening;
    expect(hidden).toContain("Loading map…");
    expect(hidden).not.toContain("secret");
    expect((await pages(true)("/explore")).opening).toBeUndefined();
  });

  it("fills in a public map's tags even when the catalogue is off, noindex", async () => {
    const page = await pages(false)("/m/parks");
    expect(page.status).toBe(200);
    expect(page.head).toContain("<title>Parks</title>");
    expect(page.head).toContain("A map published with kartaCMS.");
    expect(page.head).toContain("https://maps.example.test/pub/thumbnails/t1");
    expect(page.head).toContain("noindex");
    const on = await pages(true)("/m/parks");
    expect(on.head).not.toContain("noindex");
    // Public, but no admin listed it (D-208): it opens, and stays out of search engines.
    const unlisted = await pages(true)("/m/visitors");
    expect(unlisted).toMatchObject({ status: 200 });
    expect(unlisted.head).toContain("<title>Parks</title>");
    expect(unlisted.head).toContain("noindex");
  });

  it("gives a private or unknown map the generic page", async () => {
    const page = await pages(true)("/m/secret");
    expect(page).toEqual({
      status: 200,
      head: '<title>Map</title>\n    <meta name="robots" content="noindex" />',
      opening: openingHtml(),
    });
    expect((await pages(true)("/m/")).status).toBe(404);
    // A NUL, which PostgreSQL refuses in text.
    expect((await pages(true)("/m/%00parks")).status).toBe(404);
  });

  it("answers 404 for /explore pages while the catalogue is off", async () => {
    for (const path of ["/explore", "/explore/", "/explore/layers/trees"]) {
      const page = await pages(false)(path);
      expect(page.status).toBe(404);
      expect(page.head).toContain("noindex");
      expect(page.head).not.toContain("Trees");
    }
  });

  it("fills in /explore and a listed layer while on; others are 404", async () => {
    const explore = await pages(true)("/explore");
    expect(explore.status).toBe(200);
    expect(explore.head).toContain("<title>Open &lt;data&gt;</title>");
    expect(explore.head).toContain("https://maps.example.test/explore");
    const layer = await pages(true)("/explore/layers/trees");
    expect(layer.status).toBe(200);
    expect(layer.head).toContain("<title>Trees · Open &lt;data&gt;</title>");
    expect(layer.head).toContain('content="All trees"');
    expect(layer.head).toContain('href="https://maps.example.test/explore/layers/trees"');
    for (const path of ["/explore/layers/private", "/explore/layers", "/explore/other/x"]) {
      expect((await pages(true)(path)).status).toBe(404);
    }
  });

  it("puts the owner's name, picture and look into /explore's pages (D-199)", async () => {
    const heroImage = "6f1c2c1e-6b8a-4c55-9d2e-1f8a3b5c7d91.webp";
    const own = pages(true, { name: 'City "X"', hero: "picture", heroImage });
    const explore = (await own("/explore")).head;
    expect(explore).toContain("<title>Open &lt;data&gt; · City &quot;X&quot;</title>");
    expect(explore).toContain('property="og:site_name" content="City &quot;X&quot;"');
    expect(explore).toContain(`https://maps.example.test/pub/catalogue/images/${heroImage}`);
    expect(explore).toContain('<meta name="karta:look" content="{&quot;name&quot;');
    // A layer without a picture of its own.
    const layer = (await own("/explore/layers/trees")).head;
    expect(layer).toContain("<title>Trees · City &quot;X&quot;</title>");
    expect(layer).toContain(heroImage);
    expect((await own("/explore/layers/private")).head).toContain("karta:look");
    expect((await own("/m/parks")).head).not.toContain("karta:look");
    expect((await pages(false, { name: "City" })("/explore")).head).not.toContain("karta:look");
  });
});

describe("a Markdown description in a page's head (D-201)", () => {
  it.each([
    [
      "# Parks\n\nAll **parks** of the *city*,\nwith `code`.",
      "Parks All parks of the city, with code.",
    ],
    ["- one\n- two\n\n1. three", "one two three"],
    ["See [the map](https://example.org/a) and ![a tree](x.jpg)", "See the map and a tree"],
    ["> quoted\n\n---\n\n| a |\n|---|", "quoted | a |"],
    [
      "snake_case_name, 2 * 3 * 4, #12 and \\*this\\*",
      "snake_case_name, 2 * 3 * 4, #12 and *this*",
    ],
    ["<b>x</b> <https://example.org/>", "<b>x</b> https://example.org/"],
    ["**`x`**", "x"],
    ["---", ""],
  ])("%j", (markdown, plain) => {
    expect(plainText(markdown)).toBe(plain);
  });

  it("is quick for any text", () => {
    const started = performance.now();
    for (const part of [
      "*",
      "* a",
      "[",
      "[a](",
      "`",
      "\n",
      " ",
      "_a",
      "\\",
      "> ",
      "~~a*",
      "<http://",
    ]) {
      plainText(part.repeat(100_000));
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("writes the title as text, and only a plain colour into the opening", () => {
    const html = openingHtml({ title: "<img src=x> $&", background: "red;x:url(//a)" });
    expect(html).toContain("&lt;img src=x&gt; $&amp;");
    expect(html).not.toContain("url(");
    // Light text on a dark map, so that both can be read.
    expect(openingHtml({ title: "Night", background: "#101820" })).toContain(
      "background:#101820;color:#f6f0e5",
    );
    expect(injectOpening("<body><!--karta:opening--></body>", "$& <p>")).toBe(
      "<body>$& <p></body>",
    );
  });

  it("falls back to our words when only marks are left", async () => {
    const page = viewerPages({
      publicAppUrl: "https://maps.example.test",
      settings: { catalogue: async () => CATALOGUE_DEFAULT },
      catalogue: {
        mapPage: async (slug) => ({
          title: slug,
          description: slug === "marks" ? "---" : "**All** <parks>",
          thumbnailId: null,
          listed: true,
          background: null,
        }),
        layerPage: async () => undefined,
        sitemap: async () => [],
      },
    });
    expect((await page("/m/marks")).head).toContain("A map published with kartaCMS.");
    expect((await page("/m/parks")).head).toContain('content="All &lt;parks&gt;"');
  });
});

describe("the owner's look (D-199)", () => {
  const LOGO = "6f1c2c1e-6b8a-4c55-9d2e-1f8a3b5c7d90.png";
  const HERO = "6f1c2c1e-6b8a-4c55-9d2e-1f8a3b5c7d91.webp";

  it("gives addresses, and the painting when there is no picture", () => {
    expect(catalogueLook(CATALOGUE_DEFAULT)).toEqual({
      name: null,
      logoUrl: null,
      logoDarkUrl: null,
      hero: "painting",
      heroUrl: null,
      heroShade: 60,
      accent: null,
      headerLinks: [],
      footerLinks: [],
      signIn: true,
    });
    const setting = { ...CATALOGUE_DEFAULT, logo: LOGO, hero: "picture" as const };
    expect(catalogueLook(setting)).toMatchObject({
      logoUrl: `/pub/catalogue/images/${LOGO}`,
      hero: "painting",
    });
    expect(catalogueLook({ ...setting, heroImage: HERO }).heroUrl).toContain(HERO);
  });

  it("shows only the pictures in use", () => {
    const setting = { ...CATALOGUE_DEFAULT, logo: LOGO, heroImage: HERO };
    expect(showsImage(setting, LOGO)).toBe(true);
    // Kept for later, while the heading has the painting.
    expect(showsImage(setting, HERO)).toBe(false);
    expect(showsImage({ ...setting, hero: "picture" }, HERO)).toBe(true);
  });

  it("reads a stored value leniently", () => {
    expect(
      parseCatalogueSetting({
        enabled: true,
        name: " City ",
        logo: "../secret",
        hero: "video",
        heroShade: 5,
        accent: "red;}",
        featured: "all",
        headerLinks: [{ label: "x", url: "javascript:alert(1)" }],
        signIn: 0,
      }),
    ).toEqual({ ...CATALOGUE_DEFAULT, enabled: true, name: "City" });
  });
});

describe("robots.txt and sitemap.xml (D-124)", () => {
  const APP = "https://maps.example.test";

  it("disallows everything while off, and lists nothing", () => {
    expect(robotsTxt(false, APP)).toBe("User-agent: *\nDisallow: /\n");
    expect(sitemapXml(null, APP)).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>\n',
    );
  });

  it("allows the catalogue and names the sitemap while on", () => {
    const robots = robotsTxt(true, APP);
    expect(robots).toContain("Allow: /explore\n");
    expect(robots).toContain("Allow: /m/\n");
    expect(robots).toContain("Disallow: /\n");
    expect(robots).toContain("Sitemap: https://maps.example.test/sitemap.xml");
  });

  it("lists /explore, layers and maps with their last change, escaped", () => {
    const xml = sitemapXml(
      [
        { type: "layer", slug: "a&b", updatedAt: "2026-12-01T00:00:00.000Z" },
        { type: "map", slug: "parks", updatedAt: "2026-12-02T00:00:00.000Z" },
      ],
      APP,
    );
    expect(xml).toContain(
      "<url><loc>https://maps.example.test/explore</loc><lastmod>2026-12-02T00:00:00.000Z</lastmod></url>",
    );
    expect(xml).toContain("<loc>https://maps.example.test/explore/layers/a%26b</loc>");
    expect(xml).toContain(
      "<url><loc>https://maps.example.test/m/parks</loc><lastmod>2026-12-02T00:00:00.000Z</lastmod></url>",
    );
  });
});

describe("developer links (D-122)", () => {
  const urls = { ogcBaseUrl: "https://x.test/ogc", pubBaseUrl: "https://x.test/pub" };
  const rels = (layer: Parameters<typeof layerLinks>[0]) =>
    layerLinks(layer, urls).map((l) => `${l.rel} ${l.href}`);

  it("gives each kind of layer only the links it has", () => {
    expect(
      rels({
        slug: "parks",
        kind: "vector",
        sourceType: "postgis_table",
        hasFeatures: true,
        tileEncoding: null,
      }),
    ).toEqual([
      "style https://x.test/pub/layers/parks/style.json",
      "tilejson https://x.test/ogc/collections/parks/tiles/WebMercatorQuad?f=tilejson",
      "ogc-collection https://x.test/ogc/collections/parks",
      "ogc-tiles https://x.test/ogc/collections/parks/tiles/WebMercatorQuad/{z}/{y}/{x}",
      "ogc-items https://x.test/ogc/collections/parks/items",
    ]);
    expect(
      rels({
        slug: "r",
        kind: "vector",
        sourceType: "remote",
        hasFeatures: false,
        tileEncoding: null,
      }),
    ).toEqual(["style https://x.test/pub/layers/r/style.json"]);
    expect(
      rels({
        slug: "dem",
        kind: "raster",
        sourceType: "upload",
        hasFeatures: false,
        tileEncoding: "dem",
      }),
    ).toEqual([
      "style https://x.test/pub/layers/dem/style.json",
      "tilejson https://x.test/pub/layers/dem/tilejson.json",
    ]);
    expect(
      rels({
        slug: "img",
        kind: "raster",
        sourceType: "upload",
        hasFeatures: false,
        tileEncoding: "image",
      }),
    ).toEqual([
      "style https://x.test/pub/layers/img/style.json",
      "tilejson https://x.test/ogc/collections/img/map/tiles/WebMercatorQuad?f=tilejson",
      "ogc-collection https://x.test/ogc/collections/img",
      "ogc-tiles https://x.test/ogc/collections/img/map/tiles/WebMercatorQuad/{z}/{y}/{x}",
    ]);
  });
});
