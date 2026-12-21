# Bundled fonts

kartaCMS ships glyphs for three fonts, so map labels work on a fresh install with no third-party service (D-064):

- Noto Sans Regular
- Noto Sans Bold
- Noto Sans Italic

They are the static, hinted TTFs from the Noto project's official distribution, [notofonts/notofonts.github.io](https://github.com/notofonts/notofonts.github.io), pinned to one commit.

## Licence

The fonts are under the SIL Open Font License 1.1. The licence text, from the same commit, is in `OFL.txt`. The fonts themselves are not in this repository; they are downloaded when glyphs are built.

## Files

- `fonts.json`: the font-stack name, file, URL and sha256 of each TTF. It is the single list for the `karta-app` image, the dev script and the worker (which refuses uploaded fonts with these names).
- `build_glyphs.py`: downloads the TTFs (or reuses a cached copy), checks each sha256, and runs `build_pbf_glyphs`. It checks that every PBF carries the expected font-stack name and that all 256 ranges exist.

## Where the glyphs are built

- **Image:** a build stage of `apps/karta-app/Dockerfile` writes them to `/app/apps/karta-app/server/glyphs`.
- **Development:** `scripts/build-glyphs.sh` writes them to `apps/karta-app/server/glyphs` (gitignored), using the worker's dev image. Run it once.

## Updating the pins

1. Pick a commit of `notofonts/notofonts.github.io`.
2. Change the commit in each `url` (and in `source`).
3. Download the three files from those URLs and put their `sha256sum` in `fonts.json`.
4. Copy `fonts/LICENSE` from the same commit to `OFL.txt`.
5. Run `scripts/build-glyphs.sh` and build the `karta-app` image.

Keep the `name` values: styles refer to fonts by these names.
