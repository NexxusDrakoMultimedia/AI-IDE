# Security policy

## Supported versions

Only the latest release and the current `main` branch are supported. Fixes go to `main` and are released as a patch version.

## What matters most

The IDE runs on your own machine and can run commands: Claude's, and yours in the terminal. Anything that lets someone else make it do that is the most serious kind of report. That includes:

- A way to reach the API without the password when one is set, or from another website open in your browser (cross-site requests, DNS rebinding, a bad Host check).
- An approval link or share link that works after it expires or is revoked, or that shows or does more than it should.
- Script injection: chat text, a file name, git output or Claude's reply that runs as code in the page instead of showing as text.
- Command injection: input that reaches a shell as code.
- A secret (a token, password or key) that is stored, logged, exported or shared in plain text when it should be hashed or redacted.
- A turn that edits a protected path, or an unattended turn that gets around its deny list.

## Reporting a vulnerability

Please report it privately, not in a public issue: open the repository's **Security** tab and choose **Report a vulnerability**. Include what you did, what you expected and what happened. I'll reply as soon as I can, fix it, and credit you if you'd like.
