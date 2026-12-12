import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIssueComment,
  diffItems,
  getBaroItems,
  getIssueLocale,
  updateIssueOverview,
} from '../scripts/track-baro-localization.mjs';

const makeLocale = (items) => ({
  tabs: { tasks: { ui: { baro: { item: items } } } },
});

const issueBody = `<!-- baro-tracker:locale=pt -->

### Overview
- [ ] Cosmetics
- [ ] Decorations
- [X] Mods

---

### Lists by categories:
#### Cosmetics:
<details>
  <summary>View items</summary>
- [X] Item A | Item A PT
- [ ] Item B | Item B
</details>

#### Decorations:
<details>
- [ ] Decoration A | Decoração A
</details>

#### ✅ Mods:
<details>
- [X] Mod A | Mod A
- [X] Mod B | Mod B
</details>
`;

test('extracts only string entries from the Baro item object', () => {
  assert.deepEqual(getBaroItems(makeLocale({ A: 'Alpha', B: 'Beta', ignored: null })), {
    A: 'Alpha',
    B: 'Beta',
  });
});

test('rejects a locale file without the expected Baro inventory structure', () => {
  assert.throws(() => getBaroItems({ tabs: {} }), /Missing or invalid Baro item object/);
});

test('diffs additions, changed values and removals', () => {
  assert.deepEqual(diffItems({ A: 'Old', B: 'Keep' }, { A: 'New', C: 'Added' }), {
    added: [{ key: 'C', value: 'Added' }],
    updated: [{ key: 'A', before: 'Old', after: 'New' }],
    removed: [{ key: 'B', value: 'Keep' }],
  });
});

test('finds a locale marker anywhere in the issue body', () => {
  assert.equal(getIssueLocale(`Title\n\nDescription\n<!-- baro-tracker:locale=pt-BR -->\nMore text`), 'pt-br');
});

test('does not treat a marker inside a fenced code block as registration', () => {
  assert.equal(getIssueLocale('```markdown\n<!-- baro-tracker:locale=pt -->\n```'), null);
});

test('rejects missing or ambiguous locale markers', () => {
  assert.equal(getIssueLocale('No marker'), null);
  assert.equal(getIssueLocale('<!-- baro-tracker:locale=pt -->\n<!-- baro-tracker:locale=es -->'), null);
});

test('calculates percentages dynamically and updates only Overview entries', () => {
  const result = updateIssueOverview(issueBody);
  assert.equal(result.changed, true);
  assert.match(result.body, /- \[ \] Cosmetics — 50% \(1\/2\)/);
  assert.match(result.body, /- \[ \] Decorations — 0% \(0\/1\)/);
  assert.match(result.body, /- \[X\] Mods — 100% \(2\/2\)/);
  assert.match(result.body, /- \[X\] Item A \| Item A PT/);
  assert.match(result.body, /- \[ \] Item B \| Item B/);
});

test('handles an empty category without division by zero', () => {
  const body = `<!-- baro-tracker:locale=pt -->\n### Overview\n- [ ] Empty\n---\n### Lists by categories:\n#### Empty:\n<details>\n</details>`;
  const result = updateIssueOverview(body);
  assert.match(result.body, /- \[ \] Empty — 0% \(0\/0\)/);
});

test('does not change an issue with no matching overview/category structure', () => {
  const result = updateIssueOverview('Issue without tracker sections');
  assert.equal(result.changed, false);
  assert.ok(result.warning);
});

test('builds a concise comment for locale changes', () => {
  const comment = buildIssueComment({
    locale: 'pt',
    compareUrl: 'https://github.com/example/repo/compare/a...b',
    changedFiles: ['pt/pt.json'],
    localeDiff: {
      currentItems: { 'cosmetic.New Item': 'Item Novo' },
      changes: {
        added: [{ key: 'cosmetic.New Item', value: 'Item Novo' }],
        updated: [],
        removed: [],
      },
    },
    englishDiff: null,
  });
  assert.match(comment, /Baro localization update — pt/);
  assert.match(comment, /cosmetic\.New Item/);
  assert.match(comment, /Item Novo/);
});
