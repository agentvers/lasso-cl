# Lasso 1.0: page data extractor (Chrome MV3)

Lasso guesses what kind of page you are on, runs the matching extractor, and saves the result as a recipe you can replay. No account, no server, no build step.

## Install
1. Unzip. Open `chrome://extensions` and turn on Developer mode.
2. **Load unpacked** and choose the `lasso` folder. Chrome 116 or newer.
3. Click the Lasso icon to open the side panel.

## Use
1. The panel says what the page looks like and why, and ticks the matching pattern.
2. Press **Scan page**. To limit the scan, press **Select an area** first and click the page.
3. Under **Results**, copy or download Markdown, JSON or CSV.
4. Press **Save recipe**. Next time it appears at the top of the panel with a **Run** button.

For a list that is not detected correctly, use **Teach a custom list** (scope, items, fields, transforms, scroll / load more / next page).

## How detection works
| Page type | Signals (examples) | Pattern |
|---|---|---|
| article, docs | structured data, `og:type`, URL, long paragraphs | Article |
| listing | list data, category URL, repeated cards | List |
| product | Product data, `og:type` | Product |
| chat | known chat hosts, message markers | Chat |
| table | a data table with headers | Table |
| unknown | nothing conclusive | Article, List, Table, Text |

Your own tick-boxes always win over the guess. Contact is available on demand.

## Recipes
List recipes store item and field selectors. Other recipes store where the result was found; if that spot is missing on a later page, Lasso searches the whole page and marks the run `degraded`. Saving an article or product replaces a hyphenated URL slug with `*`, so `/blog/my-post` becomes `/blog/*`.

## Develop
`npm install && npm test` (jsdom). `npm run test:browser` runs the panel, background and engine in Chromium with a stand-in for `chrome.*` (needs Python Playwright and Xvfb). It does not load the packaged extension, so check that by hand.
New engine file: add it to `src/shared/content-files.js`.

## Known limits
Lists inside shadow DOM cannot be taught. Iframes, canvas and video are not read. `file://` and browser pages are not supported. Detection rules are heuristics and have not been measured on a labelled set of real sites.
