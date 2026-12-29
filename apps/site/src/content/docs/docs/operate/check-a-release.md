---
title: Check a release
description: "Make sure that Karta's files and images come from its repository."
---

Before you run Karta, you can check that its files and images were built from its public code, and that nobody changed them since. This works from version 0.9.0 on.

You need the [GitHub CLI](https://cli.github.com), version 2.49 or newer. Sign in with any GitHub account: `gh auth login`.

## The files

Run this where you downloaded them, before you unpack them:

```sh
gh attestation verify kartacms-deploy-KARTA_RELEASE.tar.gz \
  --repo mikoding9/kartacms \
  --signer-workflow mikoding9/kartacms/.github/workflows/release.yml \
  --source-ref refs/tags/vKARTA_RELEASE
```

If the command ends without an error, the file is right. If it fails, do not unpack the file.

## The images

```sh
for image in karta-app karta-worker; do
  gh attestation verify oci://ghcr.io/mikoding9/kartacms/$image:KARTA_RELEASE \
    --repo mikoding9/kartacms \
    --signer-workflow mikoding9/kartacms/.github/workflows/release.yml \
    --source-ref refs/tags/vKARTA_RELEASE
done
```

If you use the [custom tool](/docs/operate/custom-tools/) that comes with Karta, check `karta-tool-available-land` in the same way.

Each image also has a signed list of the packages in it (an SBOM). The [operations document](https://github.com/mikoding9/kartacms/blob/release/docs/operations.md) shows how to read it, how to check without a GitHub account, and how to pin the exact image that you checked.

## What this tells you

It proves that Karta's release workflow built the file or image on GitHub, from the code of that version.

It does not prove that the code has no mistakes. It also says nothing about the other images that Karta runs beside: PostgreSQL, RustFS, Hatchet and Caddy. Karta's files name the exact version of each.

A scan looks for known vulnerabilities every week. Its result is public, in [one issue](https://github.com/mikoding9/kartacms/issues?q=label%3Avulnerability-scan).
