# Karta brand

The logo files, guidelines and design tokens for Karta and kartaCMS ([D-114](../decisions/decision-log.md#d-114)).

- [`brand-guidelines.md`](brand-guidelines.md): naming, clear space, proportions, minimum sizes, backgrounds, misuse, colour and type.
- `tokens.css` and `tokens.json`: the colour, type and radius values. The admin panel uses them as a Tailwind theme in `apps/karta-app/web/src/brand/theme.css`.
- `svg/`: every logo as a vector file, in four colourways each (no suffix for light backgrounds, `-on-dark`, `-mono-ink`, `-mono-white`); `svg/guides/clear-space.svg` shows the clear space.
- `png/`: raster copies with transparent backgrounds, including the app icon at 512, 192, 180, 32 and 16 px.

The `-on-dark` and `-mono-white` files look empty on a white background; view them on a dark one.

## Using the logo and the name

The Karta logo and the names Karta and kartaCMS are **not** licensed under AGPL-3.0 or MIT, unlike the code, the SDKs and the schemas. You may use the unmodified logo and the names to refer to the project, for example in an article, a talk, or a link to it. Don't use them in a way that suggests your product, service or fork is kartaCMS or is endorsed by the project; a modified version you distribute should carry its own name and logo.

No trademark search has been done on the mark yet; a fuller trademark policy may follow.

## Fonts

Space Grotesk (wordmark and headings) and Inter (interface) are both under the SIL Open Font License. The wordmark in the logo files is outlined, so no font is needed to show it. The admin panel bundles both fonts from npm (`@fontsource`); it never loads them from a font service.
