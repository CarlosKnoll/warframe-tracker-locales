import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIssueComment,
  diffItems,
  getBaroItems,
  getIssueLocale,
  updateIssueChecklist,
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


test('checks and updates only rows represented by locale additions or updates in the triggering commit', () => {
  const result = updateIssueChecklist(issueBody, {
    changes: {
      added: [],
      updated: [
        { key: 'cosmetic.Item B', before: 'Item B', after: 'Item B PT revised' },
      ],
      removed: [
        { key: 'cosmetic.Item A', value: 'Item A PT' },
      ],
    },
  });

  assert.equal(result.changed, true);
  assert.match(result.body, /- \[X\] Item A \| Item A PT/);
  assert.match(result.body, /- \[x\] Item B \| Item B PT revised/);
  assert.equal(result.matched.length, 1);
  assert.equal(result.skipped.length, 0);
});

test('does not check pre-existing translations when the commit did not change those keys', () => {
  const result = updateIssueChecklist(issueBody, {
    changes: { added: [], updated: [], removed: [] },
  });

  assert.equal(result.changed, false);
  assert.equal(result.body, issueBody);
});

test('matches a checklist row by the English source value when its JSON key suffix differs', () => {
  const body = issueBody.replace(
    '- [ ] Item B | Item B',
    '- [ ] Nidina Armor Solstice Shoulder Plate | Auto translation',
  );
  const result = updateIssueChecklist(body, {
    changes: {
      added: [{ key: 'cosmetic.Solstice Tn Armor Curve A', value: 'Ombros: Armadura Nidina Do Solstício' }],
      updated: [],
      removed: [],
    },
    englishAfterItems: {
      'cosmetic.Solstice Tn Armor Curve A': 'Nidina Armor Solstice Shoulder Plate',
    },
  });

  assert.equal(result.matched.length, 1);
  assert.equal(result.matched[0].matchedBy, 'English source value');
  assert.match(result.body, /- \[x\] Nidina Armor Solstice Shoulder Plate \| Ombros: Armadura Nidina Do Solstício/);
});

test('disambiguates duplicate labels using the previous localized value', () => {
  const body = issueBody.replace(
    '- [ ] Item B | Item B',
    '- [ ] Item B | Auto translated\n- [ ] Item B | Previously committed PT',
  );
  const result = updateIssueChecklist(body, {
    changes: {
      added: [],
      updated: [{ key: 'cosmetic.Item B', before: 'Previously committed PT', after: 'Reviewed PT' }],
      removed: [],
    },
  });

  assert.equal(result.matched.length, 1);
  assert.match(result.body, /- \[ \] Item B \| Auto translated/);
  assert.match(result.body, /- \[x\] Item B \| Reviewed PT/);
});

test('leaves ambiguous duplicate checklist rows unchanged', () => {
  const body = issueBody.replace(
    '- [ ] Item B | Item B',
    '- [ ] Item B | Auto translated\n- [ ] Item B | Another value',
  );
  const result = updateIssueChecklist(body, {
    changes: {
      added: [],
      updated: [{ key: 'cosmetic.Item B', before: 'Not present', after: 'Reviewed PT' }],
      removed: [],
    },
  });

  assert.equal(result.changed, false);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /Ambiguous checklist row/);
  assert.match(result.body, /- \[ \] Item B \| Auto translated/);
  assert.match(result.body, /- \[ \] Item B \| Another value/);
});

test('updates the checklist before recalculating the category overview', () => {
  const checklist = updateIssueChecklist(issueBody, {
    changes: {
      added: [],
      updated: [{ key: 'cosmetic.Item B', before: 'Item B', after: 'Item B PT' }],
      removed: [],
    },
  });
  const overview = updateIssueOverview(checklist.body);

  assert.match(overview.body, /- \[X\] Cosmetics — 100% \(2\/2\)/);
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
  assert.match(comment, /only for Baro locale values added or updated in this commit/);
});
