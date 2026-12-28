/*
 * Ahrefs Web Analytics (D-243). The key is public: it is in every page.
 * astro.config.mjs checks at every build that each page has the script once.
 */
export const analytics = {
  src: "https://analytics.ahrefs.com/analytics.js",
  // Not a secret, so the secret scan (gitleaks) skips this line.
  "data-key": "GeReKGnt4i/NAFZg5BQetQ", // gitleaks:allow
};
