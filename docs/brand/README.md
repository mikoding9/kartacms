# Karta brand

The logo files, guidelines and design tokens for Karta and kartaCMS ([D-139](../decisions/decision-log.md#d-139)). Exported from the logo design canvas on 22 December 2026; this set replaces the earlier blue and orange brand ([D-114](../decisions/decision-log.md#d-114)). The admin panel uses these values as a Tailwind theme in `apps/karta-app/web/src/brand/theme.css`.

## Colours

| Name | Hex | Use |
|---|---|---|
| Soil | `#4A2E1F` | Stem of the mark, dark tone |
| Clay | `#8C4A26` | Stem of the mark, light tone |
| Ochre | `#D9A441` | Upper arm, dark tone; accent |
| Wheat | `#E8C98A` | Upper arm, light tone |
| Moss | `#3F4A2A` | Lower arm, dark tone; primary colour |
| Sage | `#7C8A4E` | Lower arm, light tone |
| Ink | `#3B2A20` | Wordmark and text |
| Stone | `#5A4636` | Secondary text |
| Paper | `#FBF7EF` | Page background |
| Sand | `#F1E9DA` | Brand backgrounds, app icon |
| Line | `#E3D8C6` | Borders |

## Type

The wordmark is Plus Jakarta Sans Bold, lowercase, with letter spacing of -0.03 em. In these files it is converted to outlines, so no font needs to be installed. Plus Jakarta Sans is licensed under the SIL Open Font License. Headings use the same typeface; body text is Inter.

## Files

`svg/` holds every logo as a vector file. Each comes in four colour versions:

- no suffix: full colour, for light backgrounds
- `-on-dark`: for dark backgrounds (cream stem, yellow and lighter green arms)
- `-mono-ink`: single colour, Ink
- `-mono-white`: single colour, white

| File | What it is |
|---|---|
| `karta-mark*.svg` | The tile k alone |
| `karta-mark-small.svg` | The mark in three flat colours with no gaps, for sizes under 24 px |
| `karta-logo*.svg` | Mark and wordmark side by side |
| `karta-logo-stacked*.svg` | Mark above the wordmark |
| `kartacms-logo*.svg` | Mark with the product name, "karta" bold and "cms" regular |
| `karta-icon.svg` | App icon: the mark on a Sand rounded square |
| `favicon.svg` | The small mark on a Sand rounded square, for favicons |

`png/` holds raster copies. The mark and lockups have transparent backgrounds. The app icon comes at 512, 192 and 180 px (from `karta-icon.svg`) and at 32 and 16 px (from `favicon.svg`).

The `-on-dark` and `-mono-white` files look empty on a white background; view them on a dark one.

## Guidelines and tokens

- `brand-guidelines.md`: naming, construction, clear space, proportions, minimum sizes, backgrounds, misuse, colour and type rules.
- `tokens/tokens.css` and `tokens/tokens.json`: the colour, type and radius values for use in code.
- `svg/guides/clear-space.svg`: the clear-space diagram.

`png/social-preview.png` is the picture shown when a link to the repository is shared. `social-preview.html` is its source, and says how to make it again.

## Using the logo and the name

The Karta logo and the names Karta and kartaCMS are **not** licensed under AGPL-3.0 or MIT, unlike the code, the SDKs and the schemas. You may use the unmodified logo and the names to refer to the project, for example in an article, a talk, or a link to it. Don't use them in a way that suggests your product, service or fork is kartaCMS or is endorsed by the project; a modified version you distribute should carry its own name and logo.

No trademark search has been done on the mark yet; a fuller trademark policy may follow.

## Fonts

Plus Jakarta Sans (wordmark and headings) and Inter (interface) are both under the SIL Open Font License. The wordmark in the logo files is outlined, so no font is needed to show it. The admin panel bundles both fonts from npm (`@fontsource-variable`); it never loads them from a font service.
