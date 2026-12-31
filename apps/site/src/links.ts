/*
 * Where the landing page's links go.
 */
import root from "../../../package.json";

export const VERSION = root.version;

export const REPOSITORY = "https://github.com/mikoding9/kartacms";
export const AT_VERSION = `${REPOSITORY}/blob/v${VERSION}`;

/*
 * A visitor signs in to the demo with GitHub and gets a publisher account for
 * about 3 days. Set `ready` to false when that does not work: the page then says
 * "Opening soon" and nothing links to the demo.
 */
export const demo = {
  ready: true as boolean,
  url: "https://demo.kartacms.com/login",
  /** The demo's list of public maps: no sign-in. */
  catalogue: "https://demo.kartacms.com/explore",
  map: (slug: string) => `https://demo.kartacms.com/m/${slug}`,
};

/*
 * The ways to reach Miko, on /feedback/. An empty form or email address is not shown:
 * feedback/README.md says how to get the form's.
 */
export const feedback = {
  // Public, not a secret: every visitor's browser sends to it.
  form: (import.meta.env.PUBLIC_FEEDBACK_FORM ??
    "https://script.google.com/macros/s/AKfycbwmO68Hb9vA2P7ilQrjdNkp-CnbHrkWvc-NQASVsnVNEWQMTY5pkUDRJqY0XZR1f1cq/exec") as string,
  email: "hello@kartacms.com" as string,
  discussions: `${REPOSITORY}/discussions`,
  issues: `${REPOSITORY}/issues/new/choose`,
};

export const links = {
  /** Karta Cloud, before it opens: its page says "coming soon". No prices or dates here. */
  cloud: "https://cloud.kartacms.com",
  cloudWaitlist: "https://cloud.kartacms.com/waitlist",
  feedback: "/feedback/",
  docs: "/docs/",
  blog: "/blog/",
  concepts: "/docs/concepts/",
  getStarted: "/docs/quick-start/",
  github: REPOSITORY,
  roadmap: "/docs/project/roadmap/",
  limitations: "/docs/operate/known-limitations/",
  changelog: "/docs/project/changelog/",
  contributing: "/docs/project/contributing/",
  why: "/docs/project/why-karta/",
  compare: "/docs/project/which-one-fits-you/",
  requirements: "/docs/operate/requirements/",
  modes: "/docs/concepts/#three-ways-to-serve-a-layer",
  licence: "/docs/project/licence-and-brand/",
  textLicence: "/docs/project/licence-and-brand/#this-website",
  statistics: "/docs/project/licence-and-brand/#visitor-statistics",
  security: "/docs/project/security/",
};
