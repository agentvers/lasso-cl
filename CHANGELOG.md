# Changelog
## 1.0.0
- New: page-type check before detection; only matching patterns are ticked.
- New: Article, Table, Chat, Contact, Text and Product results can be saved and replayed. Product pattern added.
- New: full-page scans use the scored detectors (previously never called by the UI).
- Fixed: saved recipes showed "not found" on a freshly loaded page.
- Fixed: right-click "Send to Output" did nothing.
- Fixed: a full-page scan of a blog post could report a chat.
- Removed: unused views, arbitration, old classifier and pipeline, DOM tree drawer, run diff.
- Recipes from 0.3.x can be imported.
