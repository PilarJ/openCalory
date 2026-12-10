const UPPERCASE_ACRONYMS = new Set(['BBQ', 'UHT', 'USDA', 'MSG', 'DHA', 'EPA', 'MCT', 'IPA', 'BLT', 'PBJ']);
const MINOR_WORDS = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'with']);
const NOISE_SEGMENTS = new Set([
  'broilers or fryers', 'broiler or fryer', 'meat only', 'separable lean only', 'separable lean and fat',
  'all grades', 'all varieties', 'salad or cooking', 'commercial', 'regular', 'fresh', 'fluid', 'nf', 'ns as to fat',
]);
const STATE_QUALIFIERS = new Set([
  'raw', 'cooked', 'boiled', 'hard-boiled', 'soft-boiled', 'fried', 'pan-fried', 'deep-fried', 'scrambled',
  'poached', 'steamed', 'roasted', 'baked', 'grilled', 'broiled', 'braised', 'stewed', 'smoked', 'dried',
  'dehydrated', 'canned', 'frozen', 'uncooked', 'dry',
]);
const CUT_OR_PART_NOUNS = new Set([
  'breast', 'thigh', 'wing', 'drumstick', 'leg', 'tenderloin', 'sirloin', 'ribeye', 'chuck', 'brisket',
  'loin', 'chop', 'belly', 'shoulder', 'shank', 'fillet', 'steak', 'roast', 'liver', 'heart', 'gizzard', 'yolk',
]);
const PREFIX_ADJECTIVES = new Set([
  'whole', 'white', 'brown', 'black', 'red', 'green', 'yellow', 'sweet', 'sour', 'wild', 'atlantic', 'pacific',
  'ground', 'lean', 'extra-lean', 'skim', 'nonfat', 'low-fat', 'lowfat', 'reduced-fat', 'full-fat', 'greek',
  'plain', 'unsweetened', 'sweetened', 'rolled', 'steel-cut', 'instant', 'quick', 'jasmine', 'basmati', 'arborio',
  'glutinous', 'sticky', 'dark', 'extra virgin', 'virgin', 'olive', 'coconut', 'canola', 'sunflower', 'sesame',
  'soybean', 'peanut', 'almond', 'oat', 'soy', 'evaporated', 'condensed', 'cheddar', 'mozzarella', 'parmesan',
  'swiss', 'cottage', 'ricotta', 'cream', 'whole-wheat', 'whole-grain', 'russet', 'baby', 'cherry',
]);
const PLURAL_EXCEPTIONS = new Set([
  'hummus', 'couscous', 'asparagus', 'citrus', 'molasses', 'swiss', 'glass', 'grass', 'bass', 'pass',
  'rice', 'juice', 'cheese', 'sauce', 'oats',
]);

function titleCaseSegment(segment: string): string {
  return segment.trim().split(/\s+/).filter(Boolean).map((word, index) => {
    const upper = word.toUpperCase();
    if (UPPERCASE_ACRONYMS.has(upper)) return upper;
    const lower = word.toLowerCase();
    if (index > 0 && MINOR_WORDS.has(lower)) return lower;
    return lower.split('-').map((p) => (p ? p[0].toUpperCase() + p.slice(1) : p)).join('-');
  }).join(' ');
}

function isAllCapsOrAllLower(text: string): boolean {
  const letters = text.replace(/[^a-zA-Z]/g, '');
  return Boolean(letters) && (letters === letters.toUpperCase() || letters === letters.toLowerCase());
}

/** Rewrites inverted USDA/national-table comma names into clean human-readable display names. */
export function cleanFoodDisplayName(rawName: string, brand?: string): string {
  void brand;
  const trimmed = (rawName || '').replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  if (!trimmed.includes(',')) return isAllCapsOrAllLower(trimmed) ? titleCaseSegment(trimmed) : trimmed;

  const rawSegments = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
  if (rawSegments.length <= 1) return isAllCapsOrAllLower(trimmed) ? titleCaseSegment(trimmed) : trimmed;

  const headRaw = rawSegments[0];
  const headLower = headRaw.toLowerCase();
  let prefixAdj: string | null = null;
  const cutNouns: string[] = [];
  const secondary: string[] = [];
  const states: string[] = [];
  const seenStates = new Set<string>();

  for (let i = 1; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    const segLower = seg.toLowerCase();
    if (NOISE_SEGMENTS.has(segLower)) continue;
    if (STATE_QUALIFIERS.has(segLower)) {
      if (!seenStates.has(segLower)) { seenStates.add(segLower); states.push(segLower); }
      continue;
    }
    if ((headLower === 'egg' || headLower === 'eggs') && segLower === 'white') { cutNouns.push(segLower); continue; }
    if (CUT_OR_PART_NOUNS.has(segLower)) { cutNouns.push(segLower); continue; }
    if (!prefixAdj && PREFIX_ADJECTIVES.has(segLower)) { prefixAdj = segLower; continue; }
    secondary.push(seg);
  }

  const headParts = [
    ...(prefixAdj ? [titleCaseSegment(prefixAdj)] : []),
    titleCaseSegment(headRaw),
    ...cutNouns.map(titleCaseSegment),
  ];
  let result = headParts.join(' ');
  if (secondary.length > 0) result += `, ${secondary.map(titleCaseSegment).join(', ')}`;
  if (states.length > 0) result += ` (${states.map(titleCaseSegment).join(', ')})`;
  return result;
}

function singularizeToken(token: string): string {
  if (token.length <= 3 || PLURAL_EXCEPTIONS.has(token) || token.endsWith('ss') || token.endsWith('us') || token.endsWith('is')) return token;
  if (token.endsWith('ies') && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith('oes') && token.length > 4) return token.slice(0, -2);
  if (/^(hal|loa|lea|cal|kni|shel|shea)ves$/.test(token)) return `${token.slice(0, -3)}f`;
  if (/(ches|shes|xes|zes)$/.test(token) && token.length > 4) return token.slice(0, -2);
  return token.endsWith('s') ? token.slice(0, -1) : token;
}

function tokenizeNormalized(input: string): string[] {
  if (!input) return [];
  let ascii = true;
  for (let i = 0; i < input.length; i++) {
    if (input.charCodeAt(i) >= 0x80) { ascii = false; break; }
  }
  if (ascii) {
    const tokens: string[] = [];
    let tok = '';
    for (let i = 0; i < input.length; i++) {
      let c = input.charCodeAt(i);
      const isUpper = c >= 65 && c <= 90;
      if (isUpper || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
        if (isUpper) c += 32;
        tok += String.fromCharCode(c);
      } else if (tok.length > 0) {
        tokens.push(singularizeToken(tok));
        tok = '';
      }
    }
    if (tok.length > 0) tokens.push(singularizeToken(tok));
    return tokens;
  }
  return input.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean).map(singularizeToken);
}

/** Deterministic normalized key for cross-source deduplication. */
export function buildCanonicalFoodKey(name: string, brand?: string): string {
  const nameTokens = tokenizeNormalized(name || '');
  const brandTokens = brand ? tokenizeNormalized(brand) : [];
  if (brandTokens.length === 0) return nameTokens.join(' ');
  const nameJoined = ` ${nameTokens.join(' ')} `;
  if (nameJoined.includes(` ${brandTokens.join(' ')} `)) return nameTokens.join(' ');
  return [...brandTokens, ...nameTokens].join(' ');
}

const MULTILINGUAL_ALIAS_RULES: ReadonlyArray<readonly [RegExp, readonly string[], RegExp?]> = [
  [/\brice\b.*\b(short[- ]grain|japanese|sushi)\b|\b(short[- ]grain|japanese|sushi)\b.*\brice\b/i, ['japanese rice', 'sushi rice', 'gohan', 'kanin', 'bap', 'steamed rice']],
  [/\bwhite\b.*\brice\b|\brice\b.*\bwhite\b/i, ['white rice', 'kanin', 'gohan', 'bap', 'steamed rice']],
  [/\bbrown\b.*\brice\b|\brice\b.*\bbrown\b/i, ['brown rice', 'genmai', 'hyeonmi']],
  [/\bjasmine\b.*\brice\b|\brice\b.*\bjasmine\b/i, ['jasmine rice', 'thai rice', 'kanin']],
  [/\b(glutinous|sticky)\b.*\brice\b|\brice\b.*\b(glutinous|sticky)\b/i, ['sticky rice', 'malagkit', 'mochi rice']],
  [/\begg(s)?\b/i, ['itlog', 'tamago', 'gyeran', 'huevo']],
  [/\bchicken\b/i, ['manok', 'tori', 'dak', 'pollo']],
  [/\bpork\b/i, ['baboy', 'buta', 'dwaeji', 'cerdo']],
  [/\bbeef\b/i, ['baka', 'gyuniku', 'sogogi', 'res']],
  [/\bsalmon\b/i, ['sake', 'yeoneo']],
  [/\btuna\b/i, ['maguro', 'chamchi']],
  [/\bfish\b/i, ['isda', 'sakana']],
  [/\b(shrimp|prawn)(s)?\b/i, ['hipon', 'ebi', 'saeu']],
  [/\bmilk\b/i, ['gatas', 'gyunyu', 'uyu', 'leche']],
  [/\bbread\b/i, ['tinapay', 'pan', 'ppang']],
  [/\b(noodle|noodles|ramen)\b/i, ['pancit', 'ramen', 'ramyeon', 'men', 'bihon', 'mami']],
  [/\btofu\b/i, ['tokwa', 'dubu', 'bean curd']],
  [/\bbanana(s)?\b/i, ['saging', 'platano']],
  [/\bmango(es)?\b/i, ['mangga']],
  [/\bapple(s)?\b/i, ['mansanas', 'ringo', 'sagwa']],
  [/\bsweet potato(es)?\b/i, ['kamote', 'camote', 'satsumaimo', 'goguma']],
  [/\bpotato(es)?\b/i, ['patatas', 'jagaimo', 'gamja'], /\bsweet potato(es)?\b/i],
  [/\bgarlic\b/i, ['bawang', 'ninniku', 'maneul']],
  [/\bonion(s)?\b/i, ['sibuyas', 'tamanegi', 'yangpa']],
  [/\btomato(es)?\b/i, ['kamatis']],
  [/\bcoffee\b/i, ['kape', 'kohi', 'keopi', 'cafe']],
  [/\btea\b/i, ['tsaa', 'ocha', 'cha']],
  [/\bsugar\b/i, ['asukal', 'sato', 'seoltang']],
  [/\bsalt\b/i, ['asin', 'shio', 'sogeum']],
  [/\bsoy sauce\b/i, ['toyo', 'shoyu', 'ganjang']],
  [/\bvinegar\b/i, ['suka', 'su', 'sikcho']],
  [/\boil\b/i, ['mantika', 'abura', 'gireum']],
  [/\bcheese\b/i, ['keso', 'queso', 'chizu']],
  [/\bbutter\b/i, ['mantekilya', 'mantequilla', 'bata'], /\bpeanut butter\b|\balmond butter\b/i],
  [/\boat(s|meal)?\b/i, ['oatmeal', 'rolled oats']],
];

/** Generates deduplicated search aliases preserving rawName, existing aliases, and multilingual synonyms. */
export function generateFoodAliases(rawName: string, cleanName: string, existingAliases?: string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const cleanLower = (cleanName || '').trim().toLowerCase();
  const add = (candidate?: string) => {
    const trimmed = (candidate || '').trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed || lower === cleanLower || seen.has(lower)) return;
    seen.add(lower);
    result.push(trimmed);
  };

  if (rawName && rawName.trim().toLowerCase() !== cleanLower) add(rawName);
  if (Array.isArray(existingAliases)) existingAliases.forEach(add);

  const combined = `${rawName || ''} ${cleanName || ''}`.trim();
  for (const [pattern, aliases, exclude] of MULTILINGUAL_ALIAS_RULES) {
    if (pattern.test(combined) && (!exclude || !exclude.test(combined))) aliases.forEach(add);
  }
  return result;
}
