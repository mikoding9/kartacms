/*
 * Where the landing page's links go. The roadmap, known limitations and
 * changelog point to the repository on GitHub, at the version in the root
 * package.json, until their pages under /docs/ are written.
 */
import root from "../../../package.json";

export const VERSION = root.version;

const REPOSITORY = "https://github.com/mikoding9/kartacms";
const AT_VERSION = `${REPOSITORY}/blob/v${VERSION}`;

export const links = {
  docs: "/docs/",
  guides: "/docs/guides/register-a-postgis-table/",
  quickStart: "/docs/quick-start/",
  github: REPOSITORY,
  roadmap: `${AT_VERSION}/docs/roadmap.md`,
  limitations: `${AT_VERSION}/docs/status.md#known-limitations-and-open-items`,
  changelog: `${AT_VERSION}/CHANGELOG.md`,
  contributing: `${AT_VERSION}/CONTRIBUTING.md`,
  licence: "/docs/project/licence-and-brand/",
  security: "/docs/project/security/",
};
