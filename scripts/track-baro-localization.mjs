import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const API_VERSION = '2022-11-28';
const BARO_PATH = ['tabs', 'tasks', 'ui', 'baro', 'item'];
const ZERO_SHA = '0000000000000000000000000000000000000000';
const BARO_CATEGORY_BY_PREFIX = new Map([
  ['cosmetic', 'cosmetics'],
  ['decoration', 'decorations'],
  ['mod', 'mods'],
  ['other', 'others'],
  ['prime', 'primes'],
  ['resource', 'resources'],
  ['weapon', 'weapons'],
]);

function getNestedValue(value, keys) {
  return keys.reduce((current, key) => current?.[key], value);
}

export function getBaroItems(localeJson) {
  const items = getNestedValue(localeJson, BARO_PATH);
  if (!items || typeof items !== 'object' || Array.isArray(items)) {
    throw new Error(`Missing or invalid Baro item object at ${BARO_PATH.join('.')}`);
  }

  return Object.fromEntries(
    Object.entries(items).filter(([, value]) => typeof value === 'string'),
  );
}

export function diffItems(before = {}, after = {}) {
  const added = [];
  const updated = [];
  const removed = [];

  for (const [key, value] of Object.entries(after)) {
    if (!Object.hasOwn(before, key)) {
      added.push({ key, value });
    } else if (before[key] !== value) {
      updated.push({ key, before: before[key], after: value });
    }
  }

  for (const [key, value] of Object.entries(before)) {
    if (!Object.hasOwn(after, key)) {
      removed.push({ key, value });
    }
  }

  return { added, updated, removed };
}

function removeFencedCode(text) {
  return text.replace(/^\s*```[\s\S]*?^\s*```\s*$/gm, '');
}

export function getIssueLocale(body = '') {
  const searchableBody = removeFencedCode(body);
  const matches = [...searchableBody.matchAll(/^\s*<!--\s*baro-tracker:locale=([a-z0-9]+(?:-[a-z0-9]+)*)\s*-->\s*$/gim)];
  const locales = [...new Set(matches.map((match) => match[1].toLowerCase()))];
  return locales.length === 1 ? locales[0] : null;
}

function cleanCategoryName(value) {
  return value
    .replace(/\s*[—–]\s*\d+(?:\.\d+)?%\s*\(\d+\/\d+\)\s*$/, '')
    .replace(/\s*:\s*$/, '')
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[*_`]/g, '')
    .trim();
}

function normalizeCategory(value) {
  return cleanCategoryName(value).normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ');
}

function findCategorySections(lines) {
  const listHeading = lines.findIndex((line) => /^\s*#{1,3}\s+Lists by categories\s*:?\s*$/i.test(line));
  if (listHeading < 0) return [];

  let sectionEnd = lines.length;
  for (let index = listHeading + 1; index < lines.length; index += 1) {
    if (/^\s*#{1,3}\s+/.test(lines[index])) {
      sectionEnd = index;
      break;
    }
  }

  const headings = [];
  for (let index = listHeading + 1; index < sectionEnd; index += 1) {
    const match = lines[index].match(/^\s*####\s+(.+?)\s*$/);
    if (match) headings.push({ index, label: cleanCategoryName(match[1]) });
  }

  return headings.map((heading, position) => {
    const next = headings[position + 1];
    const end = next ? next.index : sectionEnd;
    const entries = [];

    for (let index = heading.index + 1; index < end; index += 1) {
      const match = lines[index].match(/^(\s*[-*+]\s+)\[([ xX])\]\s+(.+?)\s*$/);
      if (!match) continue;

      const separator = match[3].indexOf('|');
      entries.push({
        checked: match[2].toLowerCase() === 'x',
        line: index,
        label: separator < 0 ? null : match[3].slice(0, separator).trim(),
        translation: separator < 0 ? null : match[3].slice(separator + 1).trim(),
      });
    }

    return {
      label: heading.label,
      normalized: normalizeCategory(heading.label),
      checked: entries.filter((entry) => entry.checked).length,
      total: entries.length,
      entries,
    };
  });
}

function normalizeChecklistCell(value) {
  return String(value ?? '').normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Synchronizes only Baro locale keys changed by the triggering commit.
 * Existing values in the locale JSON are deliberately not inspected as a
 * completion source; unchanged auto-translations therefore remain unchecked.
 */
export function updateIssueChecklist(body, {
  changes,
  englishBeforeItems = {},
  englishAfterItems = {},
} = {}) {
  if (!changes) return { body, changed: false, matched: [], skipped: [] };

  const lines = body.split(/\r?\n/);
  const sections = findCategorySections(lines);
  if (sections.length === 0) {
    return {
      body,
      changed: false,
      matched: [],
      skipped: [],
      warning: 'Missing category headings under `### Lists by categories:`.',
    };
  }

  const sectionMap = new Map(sections.map((section) => [section.normalized, section]));
  const matched = [];
  const skipped = [];
  let updatedCount = 0;

  // A removed locale key is intentionally not treated as a completed
  // localization. It remains visible in the generated change comment.
  const changedItems = [...(changes.added ?? []), ...(changes.updated ?? [])];

  for (const item of changedItems) {
    const separator = item.key.indexOf('.');
    if (separator < 1) {
      skipped.push({ key: item.key, reason: 'No category prefix in JSON key.' });
      continue;
    }

    const prefix = item.key.slice(0, separator).toLowerCase();
    const categoryName = BARO_CATEGORY_BY_PREFIX.get(prefix);
    if (!categoryName) {
      skipped.push({ key: item.key, reason: `Unsupported Baro category prefix: ${prefix}.` });
      continue;
    }

    const section = sectionMap.get(normalizeCategory(categoryName));
    if (!section) {
      skipped.push({ key: item.key, reason: `Issue has no ${categoryName} checklist section.` });
      continue;
    }

    const keyName = item.key.slice(separator + 1);
    let candidates = section.entries.filter((entry) => (
      entry.label !== null && normalizeChecklistCell(entry.label) === normalizeChecklistCell(keyName)
    ));
    let matchedBy = 'JSON key';

    // Some checklist labels use the English source value instead of the JSON
    // key suffix. Prefer the current English source value, then the old one.
    if (candidates.length === 0) {
      matchedBy = 'English source value';
      const sourceLabels = [englishAfterItems[item.key], englishBeforeItems[item.key]];
      for (const sourceLabel of sourceLabels) {
        if (typeof sourceLabel !== 'string' || !sourceLabel.trim()) continue;
        candidates = section.entries.filter((entry) => (
          entry.label !== null && normalizeChecklistCell(entry.label) === normalizeChecklistCell(sourceLabel)
        ));
        if (candidates.length > 0) break;
      }
    }

    // Repeated English labels can exist in the inventory. When that happens,
    // the previous/current localized cell identifies the row that was edited.
    if (candidates.length > 1) {
      for (const preferredTranslation of [item.before, item.after]) {
        if (typeof preferredTranslation !== 'string') continue;
        const exactMatches = candidates.filter((entry) => (
          normalizeChecklistCell(entry.translation) === normalizeChecklistCell(preferredTranslation)
        ));
        if (exactMatches.length === 1) {
          candidates = exactMatches;
          break;
        }
      }
    }

    if (candidates.length !== 1) {
      skipped.push({
        key: item.key,
        reason: candidates.length === 0
          ? 'No matching checklist row.'
          : `Ambiguous checklist row (${candidates.length} matches); left unchanged.`,
      });
      continue;
    }

    const entry = candidates[0];
    const value = typeof item.after === 'string' ? item.after : item.value;
    if (typeof value !== 'string') {
      skipped.push({ key: item.key, reason: 'Commit did not provide a string value.' });
      continue;
    }

    const currentLine = lines[entry.line];
    const lineMatch = currentLine.match(/^(\s*[-*+]\s+)\[([ xX])\]\s+(.+?)\s*$/);
    if (!lineMatch) {
      skipped.push({ key: item.key, reason: 'Checklist row changed while parsing; left unchanged.' });
      continue;
    }

    const delimiter = lineMatch[3].indexOf('|');
    if (delimiter < 0) {
      skipped.push({ key: item.key, reason: 'Checklist row has no English/translation separator.' });
      continue;
    }

    const englishLabel = lineMatch[3].slice(0, delimiter).trim();
    const checked = value.trim().length > 0;
    const nextLine = `${lineMatch[1]}[${checked ? 'x' : ' '}] ${englishLabel} | ${value}`;
    const lineChanged = currentLine !== nextLine;
    if (lineChanged) {
      lines[entry.line] = nextLine;
      updatedCount += 1;
    }

    matched.push({
      key: item.key,
      label: englishLabel,
      value,
      checked,
      matchedBy,
      changed: lineChanged,
    });
  }

  return {
    body: updatedCount > 0 ? lines.join('\n') : body,
    changed: updatedCount > 0,
    updatedCount,
    matched,
    skipped,
  };
}

function formatPercent(checked, total) {
  if (total === 0) return '0%';
  const rounded = Math.round((checked / total) * 1000) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

export function updateIssueOverview(body) {
  const lines = body.split(/\r?\n/);
  const overviewHeading = lines.findIndex((line) => /^\s*###\s+Overview\s*$/i.test(line));
  if (overviewHeading < 0) {
    return { body, changed: false, warning: 'Missing `### Overview` heading.' };
  }

  let overviewEnd = lines.length;
  for (let index = overviewHeading + 1; index < lines.length; index += 1) {
    if (/^\s*(?:---+|#{1,3}\s+)/.test(lines[index])) {
      overviewEnd = index;
      break;
    }
  }

  const categories = findCategorySections(lines);
  if (categories.length === 0) {
    return { body, changed: false, warning: 'Missing category headings under `### Lists by categories:`.' };
  }

  const categoryMap = new Map(categories.map((category) => [category.normalized, category]));
  let updatedCount = 0;

  for (let index = overviewHeading + 1; index < overviewEnd; index += 1) {
    const match = lines[index].match(/^(\s*[-*+]\s+)\[([ xX])\]\s+(.+?)\s*$/);
    if (!match) continue;

    const label = cleanCategoryName(match[3]);
    const category = categoryMap.get(normalizeCategory(label));
    if (!category) continue;

    const complete = category.total > 0 && category.checked === category.total;
    const percentage = formatPercent(category.checked, category.total);
    const nextLine = `${match[1]}[${complete ? 'X' : ' '}] ${label} — ${percentage} (${category.checked}/${category.total})`;

    if (lines[index] !== nextLine) {
      lines[index] = nextLine;
      updatedCount += 1;
    }
  }

  if (updatedCount === 0) {
    return {
      body,
      changed: false,
      warning: 'No Overview entries matched the detected category headings.',
      categories,
    };
  }

  return { body: lines.join('\n'), changed: true, categories, updatedCount };
}

function safeInlineCode(value) {
  return `\`${String(value).replaceAll('`', "'")}\``;
}

function limitedList(items, render, limit = 50) {
  if (items.length === 0) return '_None._';
  const lines = items.slice(0, limit).map(render);
  if (items.length > limit) lines.push(`- …and ${items.length - limit} more.`);
  return lines.join('\n');
}

function formatLocaleDiff(diff) {
  const sections = [];
  if (diff.added.length) {
    sections.push(`#### Newly added entries (${diff.added.length})\n${limitedList(diff.added, (item) => `- ${safeInlineCode(item.key)}: ${safeInlineCode(item.value || '(empty value)')}`)}`);
  }
  if (diff.updated.length) {
    sections.push(`#### Updated entries (${diff.updated.length})\n${limitedList(diff.updated, (item) => `- ${safeInlineCode(item.key)}: ${safeInlineCode(item.before)} → ${safeInlineCode(item.after)}`)}`);
  }
  if (diff.removed.length) {
    sections.push(`#### Removed entries (${diff.removed.length})\n${limitedList(diff.removed, (item) => `- ${safeInlineCode(item.key)} (previous value: ${safeInlineCode(item.value)})`)}`);
  }
  return sections;
}

function formatEnglishDiff(diff, localeItems) {
  const sections = [];
  if (diff.added.length) {
    sections.push(`#### New English inventory entries (${diff.added.length})\n${limitedList(diff.added, (item) => {
      const translation = localeItems[item.key];
      const status = typeof translation === 'string' && translation.trim() ? `translation present: ${safeInlineCode(translation)}` : 'translation missing';
      return `- ${safeInlineCode(item.key)} — ${safeInlineCode(item.value)} (${status})`;
    })}`);
  }
  if (diff.updated.length) {
    sections.push(`#### Changed English source values (${diff.updated.length})\n${limitedList(diff.updated, (item) => {
      const translation = localeItems[item.key];
      const status = typeof translation === 'string' && translation.trim() ? `current translation: ${safeInlineCode(translation)}; review it` : 'translation missing';
      return `- ${safeInlineCode(item.key)}: ${safeInlineCode(item.before)} → ${safeInlineCode(item.after)} (${status})`;
    })}`);
  }
  if (diff.removed.length) {
    sections.push(`#### Removed from English inventory (${diff.removed.length})\n${limitedList(diff.removed, (item) => `- ${safeInlineCode(item.key)} (previous source: ${safeInlineCode(item.value)})`)}`);
  }
  return sections;
}

export function buildIssueComment({ locale, compareUrl, localeDiff, englishDiff, changedFiles = [] }) {
  const sections = [];
  if (englishDiff) sections.push(...formatEnglishDiff(englishDiff, localeDiff?.currentItems ?? {}));
  if (localeDiff) sections.push(...formatLocaleDiff(localeDiff.changes));

  if (sections.length === 0) return null;
  return [
    `## Baro localization update — ${locale}`,
    '',
    `Changed files: ${changedFiles.map(safeInlineCode).join(', ') || '_not specified_'}. [View commit comparison](${compareUrl}).`,
    '',
    ...sections,
    '',
    '<sub>Checklist rows are synchronized only for Baro locale values added or updated in this commit. Existing translations that were not changed by the commit are left untouched.</sub>',
  ].join('\n\n');
}

function runGit(args, options = {}) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trimEnd();
}

function parseJsonAtCommit(commit, filePath) {
  if (!commit || commit === ZERO_SHA) return null;
  try {
    const raw = runGit(['show', `${commit}:${filePath}`]);
    return JSON.parse(raw);
  } catch (error) {
    const detail = String(error.stderr ?? error.message);
    if (detail.includes('does not exist in') || detail.includes('exists on disk, but not in')) return null;
    throw new Error(`Could not read ${filePath} at ${commit}: ${error.message}`);
  }
}

function getOptionalBaroItems(localeJson) {
  return localeJson === null ? {} : getBaroItems(localeJson);
}

function localePathFromChangedFile(filePath) {
  const parts = filePath.split('/');
  if (parts.length !== 2 || !parts[1].endsWith('.json')) return null;
  const directoryLocale = parts[0];
  const fileLocale = parts[1].slice(0, -'.json'.length);
  return directoryLocale === fileLocale ? directoryLocale.toLowerCase() : null;
}

async function githubRequest(repository, token, endpoint, options = {}) {
  const response = await fetch(`https://api.github.com/repos/${repository}${endpoint}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': 'baro-localization-tracker',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`GitHub API ${options.method ?? 'GET'} ${endpoint} failed (${response.status}): ${detail}`);
  }

  if (response.status === 204) return null;
  return response.json();
}

async function listTrackingIssues(repository, token) {
  const issues = [];
  for (let page = 1; ; page += 1) {
    const batch = await githubRequest(repository, token, `/issues?state=all&per_page=100&page=${page}`);
    for (const issue of batch) {
      if (!issue.pull_request && getIssueLocale(issue.body ?? '')) issues.push(issue);
    }
    if (batch.length < 100) break;
  }
  return issues;
}

async function recalculateIssueOverview(repository, token, issue, {
  localeChanges = null,
  englishBeforeItems = {},
  englishAfterItems = {},
} = {}) {
  // Re-fetch immediately before editing so manual checklist changes made while
  // this workflow was running are preserved.
  const latest = await githubRequest(repository, token, `/issues/${issue.number}`);
  const originalBody = latest.body ?? '';

  const checklist = localeChanges
    ? updateIssueChecklist(originalBody, {
      changes: localeChanges,
      englishBeforeItems,
      englishAfterItems,
    })
    : { body: originalBody, changed: false, matched: [], skipped: [] };

  for (const item of checklist.matched) {
    console.log(`Issue #${issue.number}: synchronized ${item.key} (${item.matchedBy}).`);
  }
  for (const item of checklist.skipped) {
    console.warn(`Issue #${issue.number}: skipped ${item.key}: ${item.reason}`);
  }

  const overview = updateIssueOverview(checklist.body);
  if (overview.warning) console.warn(`Issue #${issue.number}: ${overview.warning}`);

  const finalBody = overview.body;
  const changed = finalBody !== originalBody;
  if (!changed) {
    return { changed: false, checklist, overview };
  }

  await githubRequest(repository, token, `/issues/${issue.number}`, {
    method: 'PATCH',
    body: JSON.stringify({ body: finalBody }),
  });
  return { changed: true, checklist, overview };
}

async function createIssueComment(repository, token, issue, body) {
  await githubRequest(repository, token, `/issues/${issue.number}/comments`, {
    method: 'POST',
    body: JSON.stringify({ body }),
  });
}

function getChangedJsonPaths(before, after) {
  if (!before || before === ZERO_SHA || !after) return [];
  const output = runGit(['diff', '--name-only', before, after, '--', '*.json']);
  return output.split('\n').filter(Boolean);
}

function summarizeLocaleChange(before, after) {
  const previousItems = getOptionalBaroItems(before);
  const currentItems = getOptionalBaroItems(after);
  return { changes: diffItems(previousItems, currentItems), currentItems };
}

function compareUrl(server, repository, before, after) {
  if (!before || before === ZERO_SHA) return `${server}/${repository}/commit/${after}`;
  return `${server}/${repository}/compare/${before}...${after}`;
}

async function run() {
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  const eventName = process.env.GITHUB_EVENT_NAME;
  const server = process.env.GITHUB_SERVER_URL || 'https://github.com';

  if (!repository || !token || !eventName) {
    throw new Error('GITHUB_REPOSITORY, GITHUB_TOKEN and GITHUB_EVENT_NAME are required.');
  }

  if (eventName === 'workflow_dispatch') {
    const issues = await listTrackingIssues(repository, token);
    if (issues.length === 0) {
      console.log('No issues with a valid Baro locale marker were found.');
      return;
    }

    let updated = 0;
    for (const issue of issues) {
      const locale = getIssueLocale(issue.body);
      const localePath = path.posix.join(locale, `${locale}.json`);
      try {
        JSON.parse(await readFile(localePath, 'utf8'));
      } catch (error) {
        console.warn(`Skipping issue #${issue.number} (${locale}): cannot read ${localePath}: ${error.message}`);
        continue;
      }

      const result = await recalculateIssueOverview(repository, token, issue);
      if (result.changed) updated += 1;
    }
    console.log(`Manual recalculation complete. Updated ${updated} issue(s); no comments were posted.`);
    return;
  }

  if (eventName !== 'push') {
    throw new Error(`Unsupported event: ${eventName}`);
  }

  const before = process.env.GITHUB_EVENT_BEFORE;
  const after = process.env.GITHUB_EVENT_AFTER;
  const changedPaths = getChangedJsonPaths(before, after);
  const relevantPaths = changedPaths
    .map((filePath) => ({ filePath, locale: localePathFromChangedFile(filePath) }))
    .filter((entry) => entry.locale);

  if (relevantPaths.length === 0) {
    console.log('No locale JSON files matching <locale>/<locale>.json changed.');
    return;
  }

  const englishChange = relevantPaths.find((entry) => entry.locale === 'en');
  let englishDiff = null;
  if (englishChange) {
    const oldJson = parseJsonAtCommit(before, englishChange.filePath);
    const newJson = parseJsonAtCommit(after, englishChange.filePath);
    englishDiff = diffItems(getOptionalBaroItems(oldJson), getOptionalBaroItems(newJson));
    if (![englishDiff.added, englishDiff.updated, englishDiff.removed].some((list) => list.length)) {
      englishDiff = null;
    }
  }

  const localeChanges = new Map();
  for (const entry of relevantPaths.filter((item) => item.locale !== 'en')) {
    const oldJson = parseJsonAtCommit(before, entry.filePath);
    const newJson = parseJsonAtCommit(after, entry.filePath);
    const change = summarizeLocaleChange(oldJson, newJson);
    if ([change.changes.added, change.changes.updated, change.changes.removed].some((list) => list.length)) {
      localeChanges.set(entry.locale, { filePath: entry.filePath, ...change });
    }
  }

  if (!englishDiff && localeChanges.size === 0) {
    console.log('Changed JSON files, but the Baro item subtree was unchanged. Skipping issue updates.');
    return;
  }

  // Resolve the English labels only when a localized Baro entry changed.
  // This also supports checklist rows whose English cell is a source value
  // rather than the JSON key suffix.
  let englishBeforeItems = {};
  let englishAfterItems = {};
  if (localeChanges.size > 0) {
    englishBeforeItems = getOptionalBaroItems(parseJsonAtCommit(before, 'en/en.json'));
    englishAfterItems = getOptionalBaroItems(parseJsonAtCommit(after, 'en/en.json'));
  }

  // Delay issue discovery until after the Baro subtree diff. A non-Baro edit
  // to a locale JSON file exits above without querying or modifying issues.
  const issues = await listTrackingIssues(repository, token);
  if (issues.length === 0) {
    console.log('No issues with a valid Baro locale marker were found.');
    return;
  }

  const compare = compareUrl(server, repository, before, after);
  let updatedIssues = 0;
  let comments = 0;

  for (const issue of issues) {
    const locale = getIssueLocale(issue.body);
    if (locale === 'en') continue;
    const localeChange = localeChanges.get(locale);
    if (!englishDiff && !localeChange) continue;

    const localePath = path.posix.join(locale, `${locale}.json`);
    let currentLocaleItems = {};
    try {
      const localeJson = JSON.parse(await readFile(localePath, 'utf8'));
      currentLocaleItems = getBaroItems(localeJson);
    } catch (error) {
      console.warn(`Issue #${issue.number} (${locale}): cannot read current ${localePath}: ${error.message}`);
      continue;
    }

    const currentLocaleDiff = localeChange
      ? { changes: localeChange.changes, currentItems: localeChange.currentItems }
      : { changes: { added: [], updated: [], removed: [] }, currentItems: currentLocaleItems };
    const comment = buildIssueComment({
      locale,
      compareUrl: compare,
      localeDiff: currentLocaleDiff,
      englishDiff,
      changedFiles: [
        ...(englishChange ? [englishChange.filePath] : []),
        ...(localeChange ? [localeChange.filePath] : []),
      ],
    });

    if (comment) {
      await createIssueComment(repository, token, issue, comment);
      comments += 1;
    }

    const update = await recalculateIssueOverview(repository, token, issue, {
      localeChanges: localeChange?.changes ?? null,
      englishBeforeItems,
      englishAfterItems,
    });
    if (update.changed) updatedIssues += 1;
  }

  console.log(`Baro tracking complete. Posted ${comments} comment(s) and updated ${updatedIssues} issue overview(s).`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
