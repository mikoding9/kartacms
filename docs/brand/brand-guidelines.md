# Karta brand guidelines

How the Karta logo, colours and type are used. The admin panel and the map viewer apply them through `apps/karta-app/web/src/brand/` ([D-114](../decisions/decision-log.md#d-114)).

## Names

- **Karta** is the name people read: in the interface, in messages and in running text, with a capital K.
- **kartaCMS** only where a reader could not tell what "Karta" refers to (a sentence that also names another product called Karta, or compares it with another CMS), and for the product with a version ("kartaCMS 0.1.0"), licence and legal text, the repository and text written for search engines. A sentence that mentions a map is not such a case. Spelled exactly so: lowercase k, capital CMS, no space or hyphen; never "Karta CMS" or "KartaCMS". The rule is in [D-114](../decisions/decision-log.md#d-114).
- The logo wordmark is always lowercase: `karta`, or `karta` + `cms` in the product-name lockup.

## The logo

A letter K whose three strokes are separate layers: a stem, an upper arm and a lower arm. The gap between the arms is part of the mark; never close it.

| Version | File | Use |
|---|---|---|
| Mark | `svg/karta-mark*.svg` | Where the name is already clear from context |
| Horizontal lockup | `svg/karta-logo*.svg` | The default |
| Stacked lockup | `svg/karta-logo-stacked*.svg` | Square or narrow spaces |
| Product-name lockup | `svg/kartacms-logo*.svg` | Where the full product name is needed |
| App icon | `svg/karta-icon.svg`, `svg/favicon.svg` | App icons, favicons, anything under 16 px |

Always use the files. Do not rebuild the logo from text and shapes; the wordmark in the files is outlined.

## Clear space

Keep a margin of **X** on every side of the logo, where **X is one quarter of the mark's height**. No text, image edge or other logo enters it. See `svg/guides/clear-space.svg`.

## Lockup proportions

All measured against the mark's height, H.

| Measure | Value |
|---|---|
| Wordmark type size | 0.91 H |
| Gap between mark and wordmark | 0.17 H |
| Letter spacing of the wordmark | -0.04 em |
| Stacked: wordmark type size | 0.52 H |
| Stacked: gap below the mark | 0.12 H |
| App icon: corner radius | 23% of its width |
| App icon: mark size | 70% of its width, centred |

## Minimum size

| Version | Screen | Print |
|---|---|---|
| Mark | 16 px tall | 5 mm |
| Horizontal lockup | 20 px tall | 6 mm |
| Product-name lockup | 24 px tall | 7 mm |
| Stacked lockup | 48 px tall | 14 mm |

Below 16 px, use the app icon, not the bare mark.

## Which version on which background

| Background | Version | File suffix |
|---|---|---|
| White or Cloud | Full colour | none |
| Ink, or a dark photo | On dark: white stem, Signal Orange and Layer Blue arms | `-on-dark` |
| Karta Blue, or any strong colour | Single colour, white | `-mono-white` |
| Light tints, one-colour print | Single colour, Ink | `-mono-ink` |

## Do not

- Stretch or squash the logo.
- Rotate it.
- Recolour it, or swap the colours of the strokes.
- Put the full-colour version on a strong colour.
- Retype the wordmark in another font.
- Add shadows, outlines or other effects.
- Close the gap between the two arms, or change the order of the layers.
- Place it on a busy photo without a plain area behind it.

## Colours

| Name | Hex | Role | As text on white |
|---|---|---|---|
| Karta Blue | `#1463FF` | Primary: buttons, links, the stem | Yes, 4.9 to 1 |
| Signal Orange | `#FF7A1A` | Accent only, used sparingly | No, 2.6 to 1 |
| Layer Blue | `#7DA6FF` | Support: the lower arm, illustrations | No, 2.4 to 1 |
| Ink | `#0E1726` | Text and dark backgrounds | Yes, 18 to 1 |
| Slate | `#4A5568` | Secondary text | Yes, 7.5 to 1 |
| Cloud | `#F3F5F9` | Page background | Not for text |
| Line | `#D5DBE5` | Borders and dividers | Not for text |

More contrast ratios, for reference:

| Pair | Ratio | Passes for body text (4.5 to 1) |
|---|---|---|
| White on Karta Blue | 4.9 to 1 | Yes |
| Karta Blue on Cloud | 4.5 to 1 | Just; prefer white behind blue text |
| Signal Orange on Ink | 6.9 to 1 | Yes |
| Layer Blue on Ink | 7.5 to 1 | Yes |
| Karta Blue on Ink | 3.6 to 1 | No; large text and icons only |
| Slate on Cloud | 6.9 to 1 | Yes |

Signal Orange and Layer Blue are for shapes, highlights and illustrations on light backgrounds, never for body text there.

## Type

| Use | Typeface | Weight | Notes |
|---|---|---|---|
| Wordmark | Space Grotesk | Bold (700) | Lowercase, letter spacing -0.04 em |
| Headings | Space Grotesk | Bold (700), Medium (500) | Letter spacing -0.02 em, line height 1.1 |
| Body and interface | Inter | Regular (400), Medium (500) | 16 px, line height 1.5 |

Both typefaces are licensed under the SIL Open Font License.

## Shape

- Cards: 16 px corner radius. Elements inside a card: 12 px or 10 px.
- App icon: 23% corner radius.

## Tokens

`tokens.css` has these values as CSS custom properties, and `tokens.json` has the same values as data.

## Status

This is a first guideline for a new project. The colour names, the size limits and the naming rule for running text were proposed during design and can still change. No trademark search has been done on the mark.
