use std::collections::{HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;

use crate::schema::FoodRow;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComparableKind { Per100, PerServing }

#[derive(Debug, Clone, Copy)]
pub struct ComparableMacros {
    pub kind: ComparableKind,
    pub calories: f64,
    pub protein: f64,
    pub carbs: f64,
    pub fat: f64,
    pub fiber: f64,
}

pub fn to_comparable_macros(row: &FoodRow) -> ComparableMacros {
    let (kind, scale) = if row.basis == "per100g" || row.basis == "per100ml" {
        (ComparableKind::Per100, 1.0)
    } else if let Some(g) = row.serving_weight_grams.filter(|g| g.is_finite() && *g > 0.0) {
        (ComparableKind::Per100, 100.0 / g)
    } else {
        (ComparableKind::PerServing, 1.0)
    };
    ComparableMacros {
        kind,
        calories: row.calories * scale,
        protein: row.protein * scale,
        carbs: row.carbs * scale,
        fat: row.fat * scale,
        fiber: row.fiber * scale,
    }
}

fn within_tolerance(a: f64, b: f64, abs_tol: f64, pct_tol: f64) -> bool {
    (a - b).abs() <= abs_tol.max(a.abs().max(b.abs()) * pct_tol)
}

pub fn are_macros_similar(a: ComparableMacros, b: ComparableMacros, tight: bool) -> bool {
    if a.kind != b.kind { return false; }
    let (cal_abs, cal_pct, mac_abs, mac_pct) = if tight { (15.0, 0.08, 2.0, 0.15) } else { (20.0, 0.12, 3.0, 0.20) };
    within_tolerance(a.calories, b.calories, cal_abs, cal_pct)
        && within_tolerance(a.protein, b.protein, mac_abs, mac_pct)
        && within_tolerance(a.carbs, b.carbs, mac_abs, mac_pct)
        && within_tolerance(a.fat, b.fat, mac_abs, mac_pct)
}

pub fn normalize_barcode(raw: Option<&str>) -> Option<String> {
    let digits: String = raw?.chars().filter(|c| c.is_ascii_digit()).collect();
    if !(8..=14).contains(&digits.len()) { return None; }
    Some(if digits.len() == 12 { format!("0{digits}") } else { digits })
}

pub fn strip_accents_lower(s: &str) -> String {
    s.nfkd()
        .filter(|c| !('\u{0300}'..='\u{036f}').contains(c))
        .flat_map(|c| c.to_lowercase())
        .collect()
}

const GENERIC_BRANDS: &[&str] = &[
    "generic", "unbranded", "none", "unknown", "n a", "na", "usda", "store brand", "private label",
];

const CORPORATE_SUFFIXES: &[&str] = &[
    "inc", "incorporated", "llc", "ltd", "limited", "corp", "corporation", "co", "company",
    "foods", "food", "brands", "brand", "usa", "us", "international", "intl", "products",
    "holdings", "group", "enterprises", "distribution", "distributing", "markets", "market",
    "supermarkets", "supermarket", "stores", "store", "gmbh", "sa", "sas", "bv", "nv", "plc", "pty", "the",
];

pub fn canonicalize_brand(raw: &str) -> String {
    let cleaned: String = strip_accents_lower(raw)
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { ' ' })
        .collect();
    let collapsed: Vec<&str> = cleaned.split_whitespace().collect();
    if collapsed.is_empty() { return String::new(); }
    let full = collapsed.join(" ");
    if GENERIC_BRANDS.contains(&full.as_str()) { return String::new(); }
    let filtered: Vec<&str> = collapsed.iter().copied().filter(|t| !CORPORATE_SUFFIXES.contains(t)).collect();
    let result = if filtered.is_empty() { full } else { filtered.join(" ") };
    if GENERIC_BRANDS.contains(&result.as_str()) { String::new() } else { result }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PrepGroup { Raw, Cooked, Dried, Unspecified }

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrepState {
    pub group: PrepGroup,
    pub specific: Option<&'static str>,
}

const RAW_TOKENS: &[&str] = &["raw", "uncooked", "fresh"];
const DRIED_TOKENS: &[&str] = &["dried", "dehydrated", "dry"];
const COOKED_SPECIFIC: &[&str] = &[
    "grilled", "fried", "pan-fried", "deep-fried", "baked", "roasted", "boiled",
    "hard-boiled", "soft-boiled", "steamed", "broiled", "braised", "stewed", "smoked",
    "poached", "scrambled", "sauteed", "rotisserie", "microwaved", "toasted",
];

pub fn extract_prep_state(name: &str) -> PrepState {
    let lower = strip_accents_lower(name);
    let (mut has_raw, mut has_dried, mut has_cooked) = (false, false, false);
    let mut specific: Option<&'static str> = None;

    for word in lower.split(|c: char| !c.is_ascii_alphabetic() && c != '-').filter(|w| !w.is_empty()) {
        if DRIED_TOKENS.contains(&word) {
            has_dried = true;
        } else if word == "cooked" {
            has_cooked = true;
        } else if let Some(&spec) = COOKED_SPECIFIC.iter().find(|&&s| s == word) {
            has_cooked = true;
            specific.get_or_insert(spec);
        } else if RAW_TOKENS.contains(&word) {
            has_raw = true;
        }
    }

    if has_dried { PrepState { group: PrepGroup::Dried, specific: Some("dried") } }
    else if has_cooked { PrepState { group: PrepGroup::Cooked, specific } }
    else if has_raw { PrepState { group: PrepGroup::Raw, specific: Some("raw") } }
    else { PrepState { group: PrepGroup::Unspecified, specific: None } }
}

pub fn are_prep_states_compatible(a: &PrepState, b: &PrepState) -> bool {
    if a.group == b.group {
        if a.group == PrepGroup::Cooked {
            if let (Some(sa), Some(sb)) = (a.specific, b.specific) {
                return sa == sb;
            }
        }
        return true;
    }
    (a.group == PrepGroup::Unspecified || b.group == PrepGroup::Unspecified)
        && a.group != PrepGroup::Dried
        && b.group != PrepGroup::Dried
}

const FOOD_GROUP_PATTERNS: &[&[&str]] = &[
    &["dairy", "milk", "cheese", "yogurt", "yoghurt", "butter", "cream", "egg"],
    &["poultry", "chicken", "turkey", "duck"],
    &["beef", "pork", "lamb", "veal", "meat", "sausage", "bacon", "ham"],
    &["fish", "seafood", "shellfish", "salmon", "tuna", "shrimp"],
    &["cereal", "grain", "bread", "pasta", "rice", "oat", "flour", "baked", "bakery"],
    &["fruit", "berry", "berries", "apple", "banana", "citrus"],
    &["vegetable", "veggie", "salad", "potato", "mushroom"],
    &["beverage", "drink", "juice", "soda", "coffee", "tea", "water", "alcohol", "beer", "wine"],
    &["sweet", "candy", "chocolate", "dessert", "cake", "cookie", "ice cream", "snack", "confection"],
    &["oil", "fat", "margarine", "shortening"],
    &["nut", "seed", "peanut", "almond", "legume", "bean", "lentil", "tofu", "soy"],
];

pub fn extract_food_groups(category: &str) -> u16 {
    if category.trim().is_empty() { return 0; }
    let c = category.to_lowercase();
    let mut mask = 0u16;
    for (bit, needles) in FOOD_GROUP_PATTERNS.iter().enumerate() {
        if needles.iter().any(|n| c.contains(n)) {
            mask |= 1u16 << bit;
        }
    }
    mask
}

pub fn are_food_groups_compatible(a: u16, b: u16) -> bool {
    a == 0 || b == 0 || (a & b) != 0
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VariantQualifiers {
    pub fat_level: Option<u8>,
    pub diet_level: Option<u8>,
    pub sodium_level: Option<u8>,
    pub color_or_type: Option<&'static str>,
    pub flavors: Vec<&'static str>,
    pub meat_cut: Option<&'static str>,
}

const FLAVOR_TOKENS: &[&str] = &[
    "strawberry", "vanilla", "chocolate", "blueberry", "raspberry", "blackberry", "mango", "peach",
    "apricot", "cherry", "grape", "apple", "banana", "coconut", "lemon", "lime", "orange", "pineapple",
    "watermelon", "honey", "maple", "cinnamon", "bbq", "barbecue", "spicy", "jalapeno", "habanero",
    "garlic", "onion", "ranch", "cheddar", "parmesan", "nacho", "caramel", "mocha", "coffee", "espresso",
    "mint", "peppermint", "hazelnut", "pistachio", "pecan", "walnut", "pumpkin", "ginger", "teriyaki",
    "buffalo", "cajun", "smoky", "herb", "basil", "oregano", "truffle", "matcha", "cookies", "birthday", "plain",
];

const MEAT_CUTS: &[&str] = &[
    "breast", "thigh", "wing", "drumstick", "tenderloin", "sirloin", "ribeye", "chuck",
    "brisket", "loin", "chop", "belly", "shoulder", "shank", "liver", "ground",
];

const COLOR_TYPES: &[&str] = &[
    "white", "brown", "black", "red", "green", "yellow", "dark", "milk",
    "whole-wheat", "wholewheat", "sourdough", "rye", "multigrain", "jasmine", "basmati", "wild",
];

pub fn extract_variant_qualifiers(name: &str) -> VariantQualifiers {
    let lower = strip_accents_lower(name);
    let tokens: Vec<&str> = lower.split(|c: char| !c.is_ascii_alphanumeric() && c != '%' && c != '-').filter(|t| !t.is_empty()).collect();
    let has_any = |pats: &[&str]| pats.iter().any(|p| lower.contains(p));

    let fat_level = if has_any(&["fat free", "fat-free", "nonfat", "non-fat", "skim"]) || tokens.contains(&"0%") {
        Some(1)
    } else if has_any(&["low fat", "low-fat", "lowfat", "reduced fat", "reduced-fat", "part-skim", "part skim"]) || tokens.contains(&"1%") || tokens.contains(&"2%") {
        Some(2)
    } else if has_any(&["whole milk", "full fat", "full-fat"]) {
        Some(3)
    } else { None };

    let diet_level = if has_any(&["sugar free", "sugar-free", "no sugar", "unsweetened"]) || tokens.contains(&"diet") || tokens.contains(&"zero") {
        Some(1)
    } else if tokens.contains(&"sweetened") { Some(2) } else { None };

    let sodium_level = if has_any(&["unsalted", "no salt", "sodium free", "sodium-free", "low sodium"]) {
        Some(1)
    } else if tokens.contains(&"salted") { Some(2) } else { None };

    let (mut color_or_type, mut meat_cut, mut flavors) = (None, None, Vec::new());
    for &t in &tokens {
        if meat_cut.is_none() { meat_cut = MEAT_CUTS.iter().copied().find(|&c| c == t); }
        if color_or_type.is_none() { color_or_type = COLOR_TYPES.iter().copied().find(|&ct| ct == t); }
        if let Some(&fl) = FLAVOR_TOKENS.iter().find(|&&f| f == t) {
            if !flavors.contains(&fl) { flavors.push(fl); }
        }
    }
    flavors.sort_unstable();
    VariantQualifiers { fat_level, diet_level, sodium_level, color_or_type, flavors, meat_cut }
}

fn opt_compat<T: Eq>(a: Option<T>, b: Option<T>) -> bool {
    match (a, b) { (Some(x), Some(y)) => x == y, _ => true }
}

pub fn are_variant_qualifiers_compatible(a: &VariantQualifiers, b: &VariantQualifiers) -> bool {
    a.diet_level == b.diet_level
        && opt_compat(a.fat_level, b.fat_level)
        && opt_compat(a.sodium_level, b.sodium_level)
        && opt_compat(a.meat_cut, b.meat_cut)
        && opt_compat(a.color_or_type, b.color_or_type)
        && (a.flavors.is_empty() || b.flavors.is_empty() || a.flavors == b.flavors)
}

const BOILERPLATE_PHRASES: &[&str] = &[
    "includes foods for usda s food distribution program", "includes foods for usdas food distribution program",
    "broilers or fryers", "broiler or fryer", "separable lean only", "separable lean and fat",
    "all grades", "all varieties", "salad or cooking", "meat only", "ns as to fat",
    "prepared from recipe", "ready to eat", "ready to drink", "ready to serve",
];

const CORE_NOISE_TOKENS: &[&str] = &[
    "a", "an", "and", "or", "of", "the", "with", "in", "on", "for", "to", "from", "by", "as", "at",
    "regular", "commercial", "classic", "original", "traditional", "style", "grade", "enriched",
    "unenriched", "fortified", "unfortified", "fluid", "solid", "natural", "organic", "authentic",
    "premium", "select", "quality", "fresh", "usda", "food", "foods", "distribution", "program",
    "includes", "beverages", "snacks",
];

const PLURAL_EXCEPTIONS: &[&str] = &[
    "hummus", "couscous", "asparagus", "citrus", "molasses", "swiss", "glass", "grass", "bass", "pass",
    "rice", "juice", "cheese", "sauce", "oats", "chips", "fries", "noodles", "beans", "peas", "lentils", "grits",
];

const COMMODITY_EXCLUDED_TOKENS: &[&str] = &[
    "bar", "cookie", "cake", "pie", "pizza", "soup", "salad", "sandwich", "burger", "wrap", "burrito",
    "taco", "cereal", "cracker", "chip", "chips", "pretzel", "candy", "fudge", "pudding", "muffin",
    "donut", "pastry", "breaded", "stuffed", "nugget", "patty", "kit", "meal", "bowl", "dressing",
    "dip", "glaze", "marinade", "smoothie", "shake", "latte", "protein", "supplement", "capsule",
    "tablet", "powder", "baby", "infant", "formula",
];

fn singularize(token: &str) -> String {
    if token.len() <= 3 || PLURAL_EXCEPTIONS.contains(&token) { return token.to_string(); }
    if token.ends_with("ies") && token.len() > 4 { return format!("{}y", &token[..token.len() - 3]); }
    if ["ches", "shes", "xes", "zes", "oes"].iter().any(|s| token.ends_with(s)) {
        return token[..token.len() - 2].to_string();
    }
    if token.ends_with('s') && !token.ends_with("ss") && !token.ends_with("us") {
        return token[..token.len() - 1].to_string();
    }
    token.to_string()
}

pub fn extract_core_tokens(name: &str, canonical_brand: &str) -> Vec<String> {
    let mut clean: String = strip_accents_lower(name)
        .chars()
        .map(|c| if matches!(c, '\'' | '’' | '"' | '(' | ')' | ',' | '.' | '/' | '&' | '-' | ':' | ';' | '!' | '?') { ' ' } else { c })
        .collect();
    clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    for phrase in BOILERPLATE_PHRASES {
        if clean.contains(phrase) { clean = clean.replace(phrase, " "); }
    }

    let brand_tokens: HashSet<&str> = canonical_brand.split_whitespace().filter(|t| t.len() >= 2).collect();
    let all_tokens: Vec<String> = clean.split_whitespace().map(singularize).collect();
    let mut filtered: Vec<String> = all_tokens
        .iter()
        .filter(|t| !CORE_NOISE_TOKENS.contains(&t.as_str()) && !brand_tokens.contains(t.as_str()))
        .cloned()
        .collect();
    if filtered.is_empty() { filtered = all_tokens; }
    filtered.sort();
    filtered.dedup();
    filtered
}

pub fn extract_trigrams(text: &str) -> HashMap<[u8; 3], u16> {
    let bytes: Vec<u8> = text.bytes().filter(|b| b.is_ascii_alphanumeric() || *b == b' ').collect();
    let mut map = HashMap::new();
    for w in bytes.windows(3) {
        *map.entry([w[0], w[1], w[2]]).or_insert(0) += 1;
    }
    map
}

pub fn trigram_cosine(a: &HashMap<[u8; 3], u16>, b: &HashMap<[u8; 3], u16>) -> f64 {
    if a.is_empty() || b.is_empty() { return 0.0; }
    let (mut dot, mut norm_a, mut norm_b) = (0.0f64, 0.0f64, 0.0f64);
    for (&k, &va) in a {
        let fa = va as f64;
        norm_a += fa * fa;
        if let Some(&vb) = b.get(&k) { dot += fa * (vb as f64); }
    }
    for &vb in b.values() { norm_b += (vb as f64).powi(2); }
    let denom = norm_a.sqrt() * norm_b.sqrt();
    if denom == 0.0 { 0.0 } else { dot / denom }
}

pub fn idf_weighted_jaccard(a: &[String], b: &[String], idf: &HashMap<String, f64>) -> f64 {
    if a.is_empty() || b.is_empty() { return 0.0; }
    let (mut i, mut j, mut inter, mut union) = (0, 0, 0.0f64, 0.0f64);
    let weight = |tok: &String| idf.get(tok).copied().unwrap_or(1.0);
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            std::cmp::Ordering::Equal => { let w = weight(&a[i]); inter += w; union += w; i += 1; j += 1; }
            std::cmp::Ordering::Less => { union += weight(&a[i]); i += 1; }
            std::cmp::Ordering::Greater => { union += weight(&b[j]); j += 1; }
        }
    }
    while i < a.len() { union += weight(&a[i]); i += 1; }
    while j < b.len() { union += weight(&b[j]); j += 1; }
    if union == 0.0 { 0.0 } else { inter / union }
}

pub fn is_commodity_candidate(core_tokens: &[String]) -> bool {
    !core_tokens.is_empty() && core_tokens.len() <= 4 && !core_tokens.iter().any(|t| COMMODITY_EXCLUDED_TOKENS.contains(&t.as_str()))
}
