// Curated per-provider model power ranking for the launcher's Model
// dropdown (the landing page). fillStartModels() in app.js sorts the list
// through sortModelsByPower() so the most powerful model shows first.
//
// Each provider maps to an ordered list of match patterns, MOST POWERFUL
// FIRST. A pattern matches when its normalized form is a substring of the
// model's normalized value or label (normalization: lowercase, [-_.] and
// whitespace runs collapsed to single spaces), so 'grok 4 7' matches
// 'grok-4.7' and 'DeepSeek V4.1' matches 'deepseek v4'.
//
// When several patterns match one model, the LONGEST pattern wins (most
// specific), so 'gpt-5.4-mini' ranks with 'gpt 5 4 mini' rather than the
// shorter 'gpt 5 4'. Ties keep the list order. Models matching no pattern
// keep their original relative order after all ranked models, and
// empty-value entries ('Default model') stay pinned at the top.
//
// Seeds below: Vibe follows the December 2026 benchmarks (Intelligence
// Index: DeepSeek V4.1 Flash 40.6, Mistral 5 Flash 40.4, GLM 5.3 31.3,
// Mistral 5 Nano 31.1, Mistral Large 4 26.1). The other providers are
// seeded from the repo's pricing files (src/pricing*.json) with price as
// a power proxy, newest version first within a family - REVIEW these
// orderings and edit them here as models evolve; this map is the one
// place to curate.
export const MODEL_POWER_RANKING = Object.freeze({
  vibe: Object.freeze([
    'deepseek v4',
    'mistral 5 flash',
    'glm 5',
    'mistral 5 nano',
    'mistral large',
    'devstral',
    'ministral',
  ]),
  claude: Object.freeze([
    // Fable/Mythos price above Opus in src/pricing.json; their exact
    // ordering vs Opus is a seed guess - review.
    'mythos',
    'fable',
    'opus',
    'sonnet',
    'haiku',
  ]),
  grok: Object.freeze([
    'grok 4 7',
    'grok 4 6',
    'grok 4 5',
    'grok build',
  ]),
  codex: Object.freeze([
    // Newest version first; longest-match keeps mini/nano/astra/sol
    // variants ranked by their full version pattern.
    'gpt 6 3',
    'gpt 6 2',
    'gpt 6 1',
    'gpt 6',
    'gpt 5 6',
    'gpt 5 5',
    'gpt 5 4',
    'gpt 5 3',
    'gpt 5 2',
    'gpt 5 1',
    'gpt 5',
    'codex mini',
  ]),
  antigravity: Object.freeze([
    // Price-descending seed from src/pricing_antigravity.json - review.
    'gemini 4 carbon',
    'opus',
    'gemini 4 neon',
    'sonnet',
    'gemini 4 hydrogen',
    'gemini helium',
  ]),
});

function normalize(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[-_.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Rank index of the longest matching pattern, or -1 when nothing matches.
function rankOf(patterns, item) {
  const haystack = normalize(item?.value) + ' ' + normalize(item?.label ?? item?.displayName ?? '');
  let best = -1;
  let bestLength = -1;
  patterns.forEach((pattern, index) => {
    const needle = normalize(pattern);
    if (needle && haystack.includes(needle) && needle.length > bestLength) {
      best = index;
      bestLength = needle.length;
    }
  });
  return best;
}

// Stable sort: pinned empty-value entries first (original order), then
// ranked models by pattern index (ties keep original order), then
// unmatched models in original order. Returns a new array.
export function sortModelsByPower(provider, items) {
  const list = Array.isArray(items) ? items : [];
  const patterns = MODEL_POWER_RANKING[provider];
  if (!patterns || patterns.length === 0) return [...list];
  const pinned = [];
  const ranked = [];
  const rest = [];
  list.forEach((item, index) => {
    if (!item || !item.value) {
      pinned.push({ item, index });
      return;
    }
    const rank = rankOf(patterns, item);
    if (rank >= 0) ranked.push({ item, index, rank });
    else rest.push({ item, index });
  });
  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return [...pinned, ...ranked, ...rest].map((entry) => entry.item);
}
