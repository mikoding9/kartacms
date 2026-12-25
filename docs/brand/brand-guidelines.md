# Karta brand guidelines

Working copy, revised 22 December 2026. The visual version is on the design canvas: https://claude.ai/artifact/LpyCViHC3AWeD82Ccqx6SK

This revision replaces the blue and orange "letter K in three layers" brand. The repository records the change as decision D-139.

## Names

- **Karta** is the name people read: in the interface, in headings and in sentences. Capital K.
- **kartaCMS** is used only where a reader could not tell what "Karta" refers to, and in About, licence and legal text, the repository link and text written for search engines. Written exactly so: lowercase k, capital CMS, no space.
- The logo wordmark is always lowercase: `karta`, or `karta` + `cms` in the product-name lockup.
- Technical names do not change: the repository, packages, services, schemas, environment variables and identifiers stay as they are.

This matches decision D-114 in the repository.

## The logo

A lowercase letter k built from square tiles, like map tiles laid on a map. It has three parts, each in its own hue:

| Part | Hue | Tiles |
|---|---|---|
| Stem | Brown | 15, with a single tile stepping up at the top |
| Upper arm | Yellow | 7 |
| Lower arm | Green | 9 |

The upper arm is shorter than the lower one and sits closer to the stem. That unevenness is deliberate; do not even it out. Every tile has a fixed tone, so the mark looks the same each time.

| Version | File | Use |
|---|---|---|
| Mark | `svg/karta-mark*.svg` | Where the name is already clear from context |
| Small mark | `svg/karta-mark-small.svg` | Under 24 px: three flat colours, no gaps between tiles |
| Horizontal lockup | `svg/karta-logo*.svg` | The default |
| Stacked lockup | `svg/karta-logo-stacked*.svg` | Square or narrow spaces |
| Product-name lockup | `svg/kartacms-logo*.svg` | Where the full product name is needed |
| App icon | `svg/karta-icon.svg` | App icons at 64 px and above |
| Favicon | `svg/favicon.svg` | Favicons and app icons under 64 px |

Always use the files. Do not rebuild the logo from text and shapes; the wordmark in the files is outlined.

## Construction

The mark sits on an 8 by 8 grid inside a 96 by 96 box. Each tile is 8.4 wide with a corner radius of 1.4, the pitch from one tile to the next is 9.6, and the first tile starts at 10.2.

In the lockups, the top of the wordmark's "k" lines up with the second row of tiles and its baseline with the bottom row, so the stem's single top tile rises above the word.

## Clear space

Keep a margin of **X** on every side of the logo, where **X is one quarter of the mark's height**. No text, image edge or other logo enters it. See `svg/guides/clear-space.svg`.

## Lockup proportions

All measured against the mark's height, H (the full 96-unit box).

| Measure | Value |
|---|---|
| Wordmark type size | 0.91 H |
| Gap between mark and wordmark | 0.16 H |
| Letter spacing of the wordmark | -0.03 em |
| Stacked: wordmark type size | 0.51 H |
| Stacked: gap below the mark | 0.125 H |
| App icon: corner radius | 23% of its width |
| App icon: mark size | 78% of its width, centred (86% in the favicon) |

## Minimum size

| Version | Screen | Print |
|---|---|---|
| Mark (tiled) | 24 px tall | 8 mm |
| Small mark | 12 px tall | 4 mm |
| Horizontal lockup | 24 px tall | 8 mm |
| Product-name lockup | 24 px tall | 8 mm |
| Stacked lockup | 56 px tall | 16 mm |

Below 24 px the gaps between tiles close up, so switch to the small mark or the favicon.

## Which version on which background

| Background | Version | File suffix |
|---|---|---|
| White, Paper or Sand | Full colour | none |
| Ink, or a dark photo | On dark: cream stem, yellow and lighter green arms | `-on-dark` |
| Moss, Clay, or any strong colour | Single colour, white | `-mono-white` |
| Light tints, one-colour print, stamps | Single colour, Ink | `-mono-ink` |

## Do not

- Stretch or squash the logo.
- Rotate it.
- Recolour it, swap the hues of the parts, or change which tiles are dark and light.
- Add, remove or move tiles, or make the two arms the same length.
- Put the full-colour version on a strong colour.
- Retype the wordmark in another font.
- Add shadows, outlines or other effects.
- Place it on a busy photo or a map without a plain area behind it.

## Colours

Six colours make the mark: three hues, two tones each.

| Name | Hex | In the mark | Role elsewhere | As text on white |
|---|---|---|---|---|
| Soil | `#4A2E1F` | Stem, dark | None | Yes, 12.3 to 1 |
| Clay | `#8C4A26` | Stem, light | Illustrations, highlights; the active-menu bar in the light theme | Yes, 6.7 to 1 |
| Ochre | `#D9A441` | Upper arm, dark | Accent, used sparingly; the active-menu bar in the dark theme | No, 2.3 to 1 |
| Wheat | `#E8C98A` | Upper arm, light | Illustrations | No, 1.6 to 1 |
| Moss | `#3F4A2A` | Lower arm, dark | Primary: buttons, links | Yes, 9.4 to 1 |
| Sage | `#7C8A4E` | Lower arm, light | Illustrations | No, 3.8 to 1 |

Five neutrals carry text and surfaces.

| Name | Hex | Role | As text on white |
|---|---|---|---|
| Ink | `#3B2A20` | Text, the wordmark, dark backgrounds | Yes, 13.7 to 1 |
| Stone | `#5A4636` | Secondary text | Yes, 8.9 to 1 |
| Paper | `#FBF7EF` | Page background | Not for text |
| Sand | `#F1E9DA` | Brand backgrounds, the app icon | Not for text |
| Line | `#E3D8C6` | Borders and dividers | Not for text |

More contrast ratios, for reference:

| Pair | Ratio | Passes for body text (4.5 to 1) |
|---|---|---|
| White on Moss | 9.4 to 1 | Yes |
| Ink on Ochre | 6.1 to 1 | Yes; text on an Ochre fill is Ink, never white |
| Ink on Paper | 12.8 to 1 | Yes |
| Ink on Sand | 11.3 to 1 | Yes |
| Stone on Paper | 8.3 to 1 | Yes |
| Stone on Sand | 7.4 to 1 | Yes |
| Ochre on Ink | 6.1 to 1 | Yes |
| Wheat on Ink | 8.6 to 1 | Yes |
| Sage on Ink | 3.6 to 1 | No; large text and icons only |
| Sage on Moss | 2.5 to 1 | No |

Ochre, Wheat and Sage are for shapes, highlights and illustrations on light backgrounds, never for body text there.

### Links

Moss is the link colour, but against Ink body text it is only 1.45 to 1, so colour alone does not mark a link. A link inside running text is therefore underlined: a thin line, offset from the letters, turning darker on hover. Menu items, buttons and row actions (a name in a table row, "Open the job" beside a status, a back link above a heading) are not running text and stay without an underline.

### Active menu item

The bar beside the active menu item is Clay in the light theme (5.6 to 1 on Sand) and Ochre in the dark theme. Ochre on Sand is only 1.9 to 1, too faint to show which item is selected.

### Colours on a map

Brown, yellow and green are the colours of terrain and vegetation, so they disappear on most basemaps. Drawing tools and highlights on a map are therefore not brand colours: they keep the blue `#1463FF` for drawing tools and the orange `#FF7A1A` for the feature highlight. Status colours (red, green, amber) are not brand colours either.

## Dark theme

The admin panel also has a dark theme. Its surfaces are brown-blacks taken from Soil and Ink, not neutral greys.

| Role | Hex | Contrast |
|---|---|---|
| Page | `#17120E` | |
| Sidebar | `#1E1813` | |
| Card, panel, input | `#271F19` | |
| Lines | `#3A2F26` | |
| Input borders | `#54463A` | 1.8 to 1 on a card |
| Text | `#F6F0E5` | 14.3 to 1 on a card |
| Secondary text | `#B3A38E` | 6.6 to 1 on a card |
| Placeholders and icons | `#958571` | 4.5 to 1 on a card |
| Primary (buttons, checkboxes) | `#A6B276` | 7.1 to 1 against a card |
| Text on the primary | Ink `#3B2A20` | 6.0 to 1 |
| Primary, hover | `#BAC591` | Ink on it 7.5 to 1 |
| Link | `#B8C68A` | 8.9 to 1 on a card |
| Link, hover | `#CFD9AA` | |
| Active-menu bar | Ochre `#D9A441` | 7.8 to 1 on the sidebar |

Moss is too dark to show as a button on these surfaces, so the dark primary is `#A6B276`, the lighter green of the on-dark logo, with Ink text, never white. Text on the primary is therefore white in the light theme and Ink in the dark one (`--karta-color-on-primary`). Status colours (red, green, amber) keep their own dark tints.

## In code

The admin panel's Tailwind theme names its two scales by role, not by hue, so a later brand change does not rename them: `primary-50` to `primary-950` (600 is Moss, 400 is Sage) and `neutral-50` to `neutral-950` (50 is Paper, 100 Sand, 200 Line, 600 Stone, 900 Ink). Tailwind's own `blue` and `gray` are left as Tailwind defines them. Where one value differs between themes, screens use semantic names: `surface`, `link`, `link-strong`, `on-primary`, `nav-active`, `danger`.

## Type

| Use | Typeface | Weight | Notes |
|---|---|---|---|
| Wordmark | Plus Jakarta Sans | Bold (700) | Lowercase, letter spacing -0.03 em |
| Headings | Plus Jakarta Sans | Bold (700), Medium (500) | Letter spacing -0.02 em, line height 1.15 |
| Body and interface | Inter | Regular (400), Medium (500) | 16 px, line height 1.5 |

Both typefaces are licensed under the SIL Open Font License and are on Google Fonts.

## Shape

- Cards: 8 px corner radius. Buttons, fields and elements inside a card: 6 px, as in the admin panel (D-198).
- App icon: 23% corner radius.

## Tokens

`tokens/tokens.css` has these values as CSS custom properties, and `tokens/tokens.json` has the same values as data.

## Status

The mark, the six colours and the wordmark typeface were chosen on 22 December 2026 with a designer's review. Still proposals that can change: the neutral colours, Moss as the primary colour, Plus Jakarta Sans for headings, the size limits, and keeping blue and orange for map overlays. The dark-theme palette, the link underline and Clay for the active-menu bar were added on 22 December 2026 (D-139). No trademark search has been done on the mark.
