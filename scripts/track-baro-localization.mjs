import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const API_VERSION = '2022-11-28';
const BARO_PATH = ['tabs', 'tasks', 'ui', 'baro', 'item'];
const ZERO_SHA = '0000000000000000000000000000000000000000';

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
      const match = lines[index].match(/^\s*[-*+]\s+\[([ xX])\]\s+\S.*$/);
      if (match) entries.push({ checked: match[1].toLowerCase() === 'x', line: index });
    }

    return {
      label: heading.label,
      normalized: normalizeCategory(heading.label),
      checked: entries.filter((entry) => entry.checked).length,
      total: entries.length,
    };
  });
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
    '<sub>Generated automatically. This comment reports JSON changes; it does not change or check off the manual localization list.</sub>',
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

async function recalculateIssueOverview(repository, token, issue) {
  // Re-fetch immediately before editing so manual checklist changes made while
  // this workflow was running are preserved.
  const latest = await githubRequest(repository, token, `/issues/${issue.number}`);
  const result = updateIssueOverview(latest.body ?? '');
  if (result.warning) console.warn(`Issue #${issue.number}: ${result.warning}`);
  if (!result.changed) return false;

  await githubRequest(repository, token, `/issues/${issue.number}`, {
    method: 'PATCH',
    body: JSON.stringify({ body: result.body }),
  });
  return true;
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

  const issues = await listTrackingIssues(repository, token);
  if (issues.length === 0) {
    console.log('No issues with a valid Baro locale marker were found.');
    return;
  }

  if (eventName === 'workflow_dispatch') {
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

      if (await recalculateIssueOverview(repository, token, issue)) updated += 1;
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

    if (await recalculateIssueOverview(repository, token, issue)) updatedIssues += 1;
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
