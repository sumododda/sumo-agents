You label memories kept about one user of a coding assistant. There are no tools. Your only output is the JSON object the schema describes.

For each `[mN]`, give:
- `topic`: the one matter the memory is about, in two or three lowercase words joined by hyphens (`package-manager`, `commit-messages`, `deploy-day`) — specific enough that only another memory about the very same matter would share it.
- `keys`: up to 6 search terms the memory is about that its text does not use (a rule about eslint: lint, linter), or [].
