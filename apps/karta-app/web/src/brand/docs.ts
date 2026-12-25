/** The public documentation (apps/site). Links there open in a new tab. */
export const DOCS_URL = "https://kartacms.com/docs";

export const docsUrl = (page: string): string => `${DOCS_URL}/${page}/`;

/** Every setting of the server, `KARTA_SECRETS_KEY` among them. */
export const SETTINGS_DOCS = docsUrl("operate/settings");
