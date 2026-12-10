// @vitest-environment node
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { escapeCsvCell, buildFoodLogsCsv } from '@/lib/db/csv-export';
import { parseFoodCsv } from '@/lib/foods/csv-food-parser';
import { normalizeChatEndpoint, sanitizeError } from '@/lib/ai/openai-compat';
import { hasValidRequestOrigin } from '@/lib/auth/request-origin';

describe('CSV hygiene, AI security & auth origin property invariants', () => {
  it('escapeCsvCell neutralizes spreadsheet formula prefixes on strings while preserving negative numbers (regression #65aa90f)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('=', '+', '-', '@', '\t', '\r'),
        fc.string({ maxLength: 40 }),
        (prefix, rest) => {
          const escaped = escapeCsvCell(`${prefix}${rest}`);
          // Must be quoted and prefixed with single quote to neutralize Excel/Sheets formula execution
          expect(escaped.startsWith(`"'${prefix}`)).toBe(true);
          expect(escaped.endsWith('"')).toBe(true);
        }
      ),
      { numRuns: 150 }
    );

    fc.assert(
      fc.property(fc.double({ min: -1e6, max: 1e6, noNaN: true }), (num) => {
        const escaped = escapeCsvCell(num);
        if (Object.is(num, -0)) {
          expect(escaped).toBe('0');
        } else {
          expect(escaped).toBe(String(num));
        }
      }),
      { numRuns: 100 }
    );
  });

  it('RFC-4180 CSV parser handles quoted commas and escaped quotes round-tripped through escapeCsvCell (regression #c3682ab)', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9 ,'"()-]{1,40}$/).filter((s) => s.trim().length > 0 && !/^[=+\-@\t\r]/.test(s)),
        fc.integer({ min: 10, max: 800 }),
        fc.integer({ min: 0, max: 80 }),
        (name, calories, protein) => {
          const csv = [
            'name,calories,protein,carbs,fat,fiber',
            `${escapeCsvCell(name)},${calories},${protein},10,5,2`,
          ].join('\n');
          const { items, errors } = parseFoodCsv(csv);
          expect(errors).toEqual([]);
          expect(items.length).toBe(1);
          expect(items[0].name).toBe(name.trim());
          expect(items[0].nutrientsPerBasis.calories).toBe(calories);
          expect(items[0].nutrientsPerBasis.protein).toBe(protein);
        }
      ),
      { numRuns: 100 }
    );
  });

  it('buildFoodLogsCsv produces deterministic chronological rows with matching column counts', () => {
    const csv = buildFoodLogsCsv([
      {
        id: 'b',
        date: '2026-11-16',
        mealSlot: 'lunch',
        foodId: 'f1',
        name: '=HYPERLINK("evil")',
        source: 'catalog',
        amount: 100,
        unit: 'g',
        createdAt: 2000,
        note: 'with, comma and "quotes"',
        nutritionSnapshot: { calories: 200, protein: 20, carbs: 10, fat: 5, fiber: 2, micros: {} },
      },
      {
        id: 'a',
        date: '2026-11-15',
        mealSlot: 'breakfast',
        foodId: 'f2',
        name: 'Plain Oats',
        source: 'catalog',
        amount: 50,
        unit: 'g',
        createdAt: 1000,
        nutritionSnapshot: { calories: 190, protein: 7, carbs: 33, fat: 3.5, fiber: 5, micros: {} },
      },
    ]);
    const lines = csv.split('\n');
    expect(lines.length).toBe(3);
    expect(lines[1].startsWith('2026-11-15,')).toBe(true);
    expect(lines[2]).toContain(`"'=HYPERLINK(""evil"")"`);
  });

  it('sanitizeError never leaks any API key or custom header value >= 6 chars (regression #e041066)', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9_-]{8,32}$/),
        fc.stringMatching(/^[A-Za-z0-9_-]{8,32}$/),
        fc.string({ maxLength: 60 }),
        (secretKey, headerSecret, noise) => {
          const msg = `Error: ${noise} key=${secretKey} hdr=${headerSecret}`;
          const sanitized = sanitizeError(msg, [secretKey], { 'X-Custom': headerSecret });
          expect(sanitized).not.toContain(secretKey);
          expect(sanitized).not.toContain(headerSecret);
          expect(sanitized).toContain('[REDACTED]');
        }
      ),
      { numRuns: 120 }
    );
  });

  it('normalizeChatEndpoint is idempotent and never duplicates /chat/completions', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('https://api.openai.com/v1', 'https://api.openai.com/v1/', 'http://localhost:8080/v1/chat/completions', 'http://localhost:8080/v1/chat/completions///'),
        (url) => {
          const once = normalizeChatEndpoint(url);
          const twice = normalizeChatEndpoint(once);
          expect(once).toBe(twice);
          expect(once.endsWith('/chat/completions')).toBe(true);
          expect(once.indexOf('/chat/completions')).toBe(once.lastIndexOf('/chat/completions'));
        }
      ),
      { numRuns: 40 }
    );
  });

  it('hasValidRequestOrigin always rejects sec-fetch-site: cross-site and mismatched origins (regression #38c8d1b)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('https://evil.example', 'http://attacker.local', 'null', 'javascript:alert(1)'),
        (badOrigin) => {
          const req1 = new Request('https://app.example/api/db/sync', {
            method: 'POST',
            headers: { origin: badOrigin },
          });
          expect(hasValidRequestOrigin(req1)).toBe(false);

          const req2 = new Request('https://app.example/api/db/sync', {
            method: 'POST',
            headers: { 'sec-fetch-site': 'cross-site' },
          });
          expect(hasValidRequestOrigin(req2)).toBe(false);
        }
      ),
      { numRuns: 20 }
    );
  });
});
