# Not an image to build. It pins the tools that CI runs as containers (D-222),
# in a form that Dependabot reads, so they move like the other base images.

# Finds known vulnerabilities: scripts/vulnerability-scan.py.
FROM anchore/grype:v0.124.0@sha256:4a04a5aa499cf7b31034a7a64adc098d642ab35b76535db878503dfacf8e9a77 AS grype

# Lists what an image holds (SBOM): .github/workflows/release.yml.
FROM anchore/syft:v1.58.0@sha256:1be4f32a53fdf0e20751603b88a26853044648089a017cc5cad7f5778a9fda03 AS syft
