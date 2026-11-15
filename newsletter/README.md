# The newsletter

Each issue is a Markdown file in this folder, named for its date or what it's about (`2026-12-04.md`,
`winter-update.md`). It goes to everyone who turned the newsletter on, on Postmark's `newsletter`
broadcast stream, with Postmark's unsubscribe link in the footer and one-click unsubscribe headers.
Alerts and digests are separate and don't change.

## Write an issue

Start the file with its subject between two `---` lines. A preheader, the line most inboxes show
after the subject, is optional; without one, the first paragraph is used.

```markdown
---
subject: What's new on Rave Monitor
preheader: One line about what's inside.
---

A short opening paragraph.

## A heading

- **A point.** Then what it means for the reader.
- A [link that says where it goes](https://ravemonitor.com).

![What the image shows](https://ravemonitor.com/static/example.png)
```

It understands paragraphs, `#`, `##` and `###` headings, `-` and `1.` lists, `>` quotes, `---` lines,
`**bold**`, `*italic*`, `[links](https://…)`, bare `https://` links and `![images](https://…)`.
Images need a full `https://` address. Every issue ends with an "Open Rave Monitor" button and the
footer: why they're getting it, the unsubscribe link, a link to their settings and the postal address.

To see it before sending, run `node pipeline/newsletter.js preview newsletter/<file>.md`. That writes
the email to `cache/newsletter/` as HTML and plain text.

## Send it

1. Commit the file to `main`.
2. In GitHub, open **Actions → Send the newsletter → Run workflow**, enter the file name (like
   `2026-12-04.md`) and choose **test**. It goes to the addresses in `ADMIN_EMAILS`, with "[Test]" in the
   subject.
3. If it looks right, run it again with **everyone**. Only the exact version you tested can go to
   everyone: if you change the file, send a test again first.

Each issue goes to everyone once. If a send stops part-way, run it again: it carries on with the people
it hasn't reached, and no one gets it twice. People Postmark won't deliver to (they unsubscribed,
their address bounced, or they marked an email as spam) have the newsletter turned off.

Sending to everyone needs the `NEWSLETTER_ADDRESS` secret: the postal address in the footer, which
anti-spam laws such as the US CAN-SPAM Act ask for. A P.O. box or a mailbox service address works.

## Who gets it

Only people who turn it on: with the unticked "Send me the Rave Monitor newsletter" box when they sign
in, or in Settings → Email. Nobody gets it by default. The box shows only while `NEWSLETTER = "on"` in
`worker/api/wrangler.toml`. Unsubscribing from an issue, or from all emails in an alert, turns it off,
and so does a hard bounce or a spam complaint. Postmark tells the site straight away through its
Subscription Change webhook (`/v1/postmark`). Turning it back on in Settings lifts Postmark's
unsubscribe too. The admin dashboard shows how many people get it.
