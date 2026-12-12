# warframe-tracker-locales

Centralized custom locales for the `warframe-tracker` and `warframe-tracker-web` projects.

## Purpose

This repository stores the English baseline and translated locale JSON files consumed by the Warframe Tracker applications. Locale files follow the `<locale>/<locale>.json` layout (for example, `en/en.json` and `pt/pt.json`). The English file is the baseline used by locale validation and by the Baro localization tracker.

## Repository layout

```text
.github/
  workflows/
    validate.yml
    release.yml
    track-baro-localization.yml
scripts/
  track-baro-localization.mjs
tests/
  baro-tracker.test.mjs
en/
  en.json
pt/
  pt.json
README.md
```

Additional languages can use the same `<locale>/<locale>.json` directory/file naming convention.

## GitHub Actions

### Validate Locales (`.github/workflows/validate.yml`)

**Triggers:**

- Pushes to `main`.
- Pull requests targeting `main`.
- Manual execution through `workflow_dispatch`.

**Checks:**

1. Parses every JSON file in the repository to verify JSON syntax.
2. Uses `en/en.json` as the baseline and checks that every other JSON file contains each top-level English key.

This workflow is the validation gate used by the locale release workflow. Its existing behavior is independent of the Baro tracker.

### Release Locales (`.github/workflows/release.yml`)

**Triggers:**

- Completion of the `Validate Locales` workflow on `main`.
- Manual execution through `workflow_dispatch`.

The release job proceeds after a successful validation run, or when manually dispatched. It:

1. Finds the latest semantic version tag (`vMAJOR.MINOR.PATCH`) and increments the patch version.
2. Checks out the `releases` branch, writes the new version to `manifest.json`, commits the manifest update and pushes it to `releases`.
3. Creates and pushes the new version tag from `main`.
4. Publishes a GitHub Release for that tag.

The release workflow is separate from the Baro tracking workflow. The Baro tracker does not create commits, tags, releases, or modify the `releases` branch.

### Track Baro Localization (`.github/workflows/track-baro-localization.yml`)

**Triggers:**

- A push to `main` that changes one or more JSON files.
- Manual execution through `workflow_dispatch`.

The workflow compares the Baro inventory at `tabs.tasks.ui.baro.item` between the previous and new revisions of changed locale JSON files. It only reports changes when that Baro item object actually changed; edits to other JSON properties do not create issue comments or update tracking issues.

**On a push:**

- A change to a locale file such as `pt/pt.json` is reported on the issue registered for `pt`.
- A change to `en/en.json` is reported on every registered non-English locale issue because the English inventory is the shared baseline.
- The comment summarizes Baro entries added, modified, or removed from the affected JSON file(s), and links to the commit comparison.
- The corresponding issue's category percentages are recalculated from its current checklist.

**On a manual run:**

- Every issue registered with a valid locale marker is checked.
- The category percentages in each issue's Overview are recalculated.
- No commit-change comments are posted; this mode is intended for recalculating after manually editing issue checkboxes.

**What the tracker changes:**

- It may post comments to registered tracking issues.
- It updates only the category lines in the `### Overview` section, adding each category's percentage and checked/total count. The category checkbox is checked automatically when every item in that category is checked.

**What the tracker never changes:**

- Locale JSON files or translations.
- The item checkboxes in the category lists.
- The changelog or other issue sections.
- Git branches, commits, tags, manifests, or releases.

The workflow requests `contents: read` and `issues: write` so it can inspect the checked-out repository and comment on/update issue bodies. It does not need repository contents write access.

## Registering a Baro tracking issue

Add one standalone HTML comment to the issue body for each language tracking issue:

```html
<!-- baro-tracker:locale=pt -->
```

The marker can appear anywhere in the issue body, including at the beginning or end. Keep it on its own line and outside fenced code blocks. The locale value must match the locale directory and filename: `pt` maps to `pt/pt.json`, `es` maps to `es/es.json`, and so on. Use one marker per issue.

The issue must contain these sections:

```markdown
### Overview
- [ ] Cosmetics
- [ ] Decorations

---

### Lists by categories:
#### Cosmetics:
<details>
<summary>View items</summary>
- [ ] English inventory key | Localized display name
</details>

#### Decorations:
<details>
<summary>View items</summary>
- [ ] English inventory key | Localized display name
</details>
```

Category names in the Overview must match the corresponding `####` category headings under `### Lists by categories:`. Category names are discovered dynamically; they are not hardcoded in the workflow. Use one standard Markdown task-list checkbox per item (`- [ ]` or `- [x]`).

The issue checklist remains the manual record of localization progress. The workflow does not infer completion from JSON values and never checks off individual items. After editing the checklist, run **Actions → Track Baro Localization → Run workflow** to recalculate all registered issue Overviews in one run.

## Running the Baro tracker locally

The parser and issue-body calculations use only Node.js built-ins. Run the automated tests with:

```bash
node --test tests/baro-tracker.test.mjs
```

The workflow script itself requires GitHub Actions environment variables and a token with issue write permission, so the normal local use is to run the tests rather than invoking the GitHub API script directly.
