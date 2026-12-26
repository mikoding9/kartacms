# The feedback form

The form at `/feedback/` sends to a Google Apps Script, `Code.gs`, which adds a row to a private Google spreadsheet. The website has no server of its own.

## Set it up

Once, with the Google account that will own the messages:

1. Make a new spreadsheet at <https://sheets.new>. Don't share it with anyone.
2. Choose **Extensions**, then **Apps Script**. Replace everything in the editor with `Code.gs`, and save.
3. Choose the function `setup` and **Run**. Google asks for permission: the script is your own, so allow it. The spreadsheet now has a sheet named Feedback, and old messages are deleted every day.
4. Choose **Deploy**, then **New deployment**, of the type **Web app**. Execute as: **Me**. Who has access: **Anyone**. The second is only about sending: nobody can read the sheet through it.
5. Copy the web app's address, which ends in `/exec`, into `feedback.form` in `src/links.ts`. It is not a secret.
6. Build the site, send a message with the form, and look for it in the sheet.

After a change to `Code.gs`: paste it again, then **Deploy**, **Manage deployments**, edit, and choose **New version**. The address stays the same.

## Good to know

- Without an address in `feedback.form`, the page shows the other ways only.
- At most 100 messages a day are kept. A hidden field catches simple bots.
- The page says that messages are deleted after 4 months. If you change `KEEP_MONTHS`, change the page too.
- The link under a page of the documentation names that page in the form. The visitor can take it out.
- The types in the dropdown are in `Code.gs` and in `src/pages/feedback.astro`: change both.
- To try the page with another address: `PUBLIC_FEEDBACK_FORM=http://localhost:4400 pnpm site:dev`.
