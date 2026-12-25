/*
 * Where the landing page's links go.
 */
import root from "../../../package.json";

export const VERSION = root.version;

export const REPOSITORY = "https://github.com/mikoding9/kartacms";
export const AT_VERSION = `${REPOSITORY}/blob/v${VERSION}`;

/*
 * Set `ready` to true when a visitor can sign in to the demo with GitHub and
 * gets a publisher account for 3 days. Until then the page says "Opening soon"
 * and nothing links to it.
 */
export const demo = {
  ready: false as boolean,
  url: "https://demo.kartacms.com/",
};

export const links = {
  docs: "/docs/",
  concepts: "/docs/concepts/",
  getStarted: "/docs/quick-start/",
  github: REPOSITORY,
  roadmap: "/docs/project/roadmap/",
  limitations: "/docs/operate/known-limitations/",
  changelog: "/docs/project/changelog/",
  contributing: "/docs/project/contributing/",
  requirements: "/docs/operate/requirements/",
  modes: "/docs/concepts/#three-ways-to-serve-a-layer",
  licence: "/docs/project/licence-and-brand/",
  textLicence: "/docs/project/licence-and-brand/#this-website",
  security: "/docs/project/security/",
};
