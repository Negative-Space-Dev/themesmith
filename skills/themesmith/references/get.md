# Get the theme

Use this when the theme isn't on this computer yet: the doctor printed `"inTheme": false`, or the person asks to download a theme. Follow "How to talk to the person" in SKILL.md in every message.

## 1. Which theme

If the person gave a GitHub link to the theme, use it. Otherwise run it with no link:

```bash
bun <skill>/scripts/get.ts
```

It lists the repositories the person can open, most recently changed first (`repos`). Ask which one is their store's theme, showing a few likely names. If none looks right, ask for the link.

## 2. Download it

```bash
bun <skill>/scripts/get.ts <link> [--dir <folder>]
```

Before running it, say one line: "Downloading your theme. This can take a minute." It installs Git and the GitHub CLI if they're missing, signs in to GitHub, sets Git up to use that sign-in (so saving works without an SSH key or a password), and downloads the theme to `Shopify/<name>` in the home folder. Pass `--dir` only when the person wants it somewhere else.

- **`signIn`:** send "Sign in to GitHub: open [signIn.github.url] and enter code **[code]**. Tell me when you're done." When they say they have, run the same command again with `--wait`.
- **`needsYou`:** an install the person has to do, one plain line each, as in setup.
- **`message`:** say what went wrong in plain words. "No repository that this account can open" usually means their GitHub account needs an invite to it.

When it prints `"ok": true`, it has the theme's `folder` (`alreadyThere` when it was downloaded before).

## 3. Open it

The theme's own rules load only when a session starts in its folder. Tell the person:

> ✅ Your theme is downloaded to [folder]. Start a new session in that folder and ask for your change again. I'll finish the setup there.
