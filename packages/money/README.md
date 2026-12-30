# 💶 @ultimat3/money

**Golden rule: integer minor units, currency always attached, `Intl` at the edge.**
`0.1 + 0.2 !== 0.3`, so no amount is ever a float. `Money` carries `minor` and `currency` together
— plus an optional `scale` — and arithmetic across two currencies throws instead of guessing.

`bun add @ultimat3/money` · guide: [Money](https://github.com/developerz-ai/ultimate/wiki/Money)

`Money` **is** `@ultimat3/schema`'s `MoneyValue`, and so is `@ultimat3/entity`'s: one declaration
at tier 0, aliased twice, never restated. A row a `money()` column decodes is therefore a `Money`
already — `add(row.price, shipping)` and `formatMoney(row.price, locale)` take it with no cast.
`minor` is a `number` because money is projected onto every wire the framework generates and
`JSON.stringify` refuses a bigint; the `bigint` column that backs it refuses a value past ±2^53 on
read rather than rounding it. → [Money](https://github.com/developerz-ai/ultimate/wiki/Money)

| Concern | Store | Format |
|---|---|---|
| Amount | integer minor units (`1299`) | `Intl.NumberFormat`, `style: 'currency'` |
| Currency | a 3-letter code (`'EUR'`) — shipped ISO-4217 or `registerCurrency`'d | fraction digits derived from its exponent |
| Scale | whenever it differs from the currency's, finer or coarser (`scale: 6`) | `10 ** moneyScale(amount)` — never a literal `/ 100` |
| FX rate | explicit argument + timestamp | recorded on the converted value |

## Use

```ts
import { add, allocate, formatMoney, fromDecimal, fromMinor } from '@ultimat3/money';

const price = fromDecimal('12.99', 'EUR');   // { minor: 1299, currency: 'EUR' }
const total = add(price, fromMinor(500, 'EUR')); // 1799
formatMoney(total, 'de-DE');                 // "17,99 €"
formatMoney(fromMinor(1200, 'JPY'), 'en-US');    // "¥1,200"  — 0 decimals
formatMoney(fromMinor(1234, 'KWD'), 'en-US');    // "KWD 1.234" — 3 decimals
add(price, fromMinor(500, 'USD'));               // throws X_CURRENCY_MISMATCH
```

## Minor units are not always cents

`exponentOf()` is the single source of truth: USD/EUR 2, JPY/KRW/VND/ISK 0, KWD/BHD/OMR 3.
`fromDecimal` scales by it (`'1.234'` KWD → 1234), `toDecimalString` reverses it, and
`formatMoney` sets the fraction digits from it. Hardcoding `/ 100` is a JPY bug and a KWD bug.

`formatMoney(amount, locale, { trimZeroFraction: true })` drops the fraction of a WHOLE amount and
nothing else — 1200 USD is `$12`, 1250 USD is `$12.50`, never `$12.5` (`trailingZeroDisplay:
'stripIfInteger'`, with min = max = the amount's scale). `fractionDigits` is a whole number from 0
to `MAX_FRACTION_DIGITS` (100, `Intl`'s own ceiling); anything else is `X_MONEY_SCALE_INVALID`.

## A currency the shipped rows do not carry

`As of 2026-08`, 53 ISO-4217 rows ship. They are a *convention* — one useful subset — so an app
adds its own with a call rather than a fork: a local currency, a scrip, a loyalty point, a token.

```ts
import { fromDecimal, registerCurrency } from '@ultimat3/money';

registerCurrency({ code: 'XBT', exponent: 8, name: 'Bitcoin' });
fromDecimal('1.23456789', 'XBT');            // { minor: 123456789, currency: 'XBT' }
```

Once, at boot, before the first amount in that currency is built. The rules, each a refusal:

| Rule | Refusal |
|---|---|
| three A–Z letters — `Intl` throws a `RangeError` on anything else | `X_CURRENCY_INVALID` |
| a whole exponent from 0 to `@ultimat3/schema`'s `MAX_MONEY_SCALE` — there is no safe default, and a silent 2 is the corrupted maths this package exists to prevent | `X_CURRENCY_INVALID` |
| a non-empty name | `X_CURRENCY_INVALID` |
| one code, one declaration — a second exponent reinterprets every stored amount by a power of ten, and a second name makes `currencyInfo().name` depend on import order. An **identical** re-registration is a no-op, so a module imported twice is not a crash | `X_CURRENCY_REDEFINED` |
| a shipped ISO row is not the app's to redefine | `X_CURRENCY_REDEFINED` |

`CURRENCIES` stays the shipped constant; `currencyCodes()` answers for *this* process, registrations
included. That is why one is a value and the other is a call.

## Sub-cent amounts carry a scale

`fromMinor(2, 'USD', 6)` is $0.000002 — `minor` counting 10⁻⁶ instead of the currency's own 10⁻².
A value that names no scale means the currency's, which is every amount that already exists, so
nothing about `{ minor, currency }` changes: same shape, same JSON, same columns. Only a scale
*equal* to the currency's is dropped, so a deliberately coarser one is kept too: `fromMinor(5, 'USD', 0)`
is $5 counted in whole dollars, and `rescale()` produces such values legitimately.

```ts
import { add, fromDecimal, fromMinor, moneyScale, rescale } from '@ultimat3/money';

moneyScale(fromMinor(1299, 'EUR'));              // 2 — the currency's own
moneyScale(fromMinor(2, 'USD', 6));              // 6
rescale(fromMinor(80, 'USD'), 8);                // $0.80 as 80,000,000 hundred-millionths
rescale(fromMinor(1_234_567, 'USD', 6), 2);      // throws X_MONEY_NOT_INTEGER — digits would go
rescale(fromMinor(1_234_567, 'USD', 6), 2, 'half-up');  // 123¢, the loss named at the call
fromDecimal('0.000002', 'USD', { scale: 6 });
add(fromMinor(1, 'USD'), fromMinor(2, 'USD', 6));    // meets at scale 6: 10002, nothing lost
```

Arithmetic normalises to the *finer* of two scales, never the coarser — adding a sub-cent fee to
a cent cannot round the fee away. `compare` and `equals` read the value rather than the encoding,
so 1299 EUR and 12,990,000 EUR at scale 6 are one amount. `multiply`, `divide`, `negate`,
`allocate` **and `convert`** keep the scale they were handed — a micro-priced amount is still
micro-priced in the target currency. Widening is exact and free; a *lossy* narrowing needs
a `RoundingMode` at the call site, exactly as excess precision does in `fromDecimal` — a narrowing
that drops only zeros is exact and needs no mode.

It exists because whole cents could not name the cost of a model call: 200 tokens at $0.80 per
million is $0.00016, and rounding that up to 1¢ bills 62x — a budget built on that number is
fiction. The alternative was a second money type.

## Allocation

`allocate(fromMinor(100, 'USD'), 3)` → `34, 33, 33`. Largest-remainder split: floor every part,
then hand out the leftover units one at a time, biggest fractional remainder first.
`round(100 / 3)` either loses a cent or invents one, and an invoice that does that fails
reconciliation forever. `allocateByRatios` does the same for revenue shares and line splits.
A part count is a positive integer of at most `MAX_ALLOCATION_PARTS` (1,000,000) — every part is a
`Money` held at once, so `allocate(m, 1e10)` is `X_ALLOCATION_INVALID`, where it was a bare
`RangeError` out of `new Array`. More parts than minor units is fine: the surplus parts are zero.

## Rounding is never implicit

`multiply(price, 0.19, 'half-up')` — the mode is an argument because tax and interest rules
name one in law. `half-up`, `half-even` (banker's), `down`, `up`. The default is `half-up`
and it is stated, not inherited from `Math.round`.

## Conversion

No default rate provider ships. `convert(amount, to, rate)` takes the rate explicitly and
returns the source amount, the rate, and its timestamp alongside the result — a finance
audit has to be able to reproduce the number. Implement `RateProvider` for a live feed;
`fixedRateProvider()` covers tests, seeds and manually agreed invoice rates.

A rate may also carry `ratio` — the exact `Fraction` its `rate` approximates — and `convert`
scales by that when it is there. It is how a derived direction stays exact: a table naming
`USD/EUR: 0.92` names 23/25, so `fixedRateProvider` answers EUR→USD with 25/23 rather than the
double `1 / 0.92`, whose own decimal spelling rounds a large amount one minor unit low. `rate`
stays the readable number the audit trail records.

`convert` preserves the amount's own `scale`. `convert(fromMinor(2, 'USD', 6), 'EUR', parity)` is
€0.000002, not €0.02 — the target currency's minor unit decides nothing about a value that
already carries its own precision. `convertWith` on a same-currency pair stamps `at` from an
injected `Clock` (`{ clock }`, default `systemClock`) or from an explicit `{ at }`, never from
the epoch: `ExchangeRate.at` is the audit trail.

| Export | Does |
|---|---|
| `convert(amount, to, rate, { rounding? })` | exact conversion with the rate given; a rate for another pair is `X_RATE_MISSING` |
| `convertWith(provider, amount, to, { at?, clock?, rounding? })` | asks a `RateProvider`, then `convert`s; a pair it does not answer is `X_RATE_MISSING`, never parity |
| `rateUnusable(from, to, field)` | the `X_RATE_MISSING` a rate earns when its `rate`, `at` or `ratio` cannot be used — the cause names the field |

## Reading what a person typed

`parseAmount(text, { currency, locale })` reads an amount in the person's own notation — their
decimal mark, their grouping, their digits — and returns a `Money` through `fromDecimal`. Anything
it cannot read exactly is `X_MONEY_INPUT_INVALID`: a group separator out of the locale's grouping
(`1.5` in `de-DE` is neither 1.5 nor 15), a second decimal mark, more fraction digits than the
currency has. `parseAmount('1.299,50', { currency: 'EUR', locale: 'de-DE' })` is 129950 EUR.
`formatMoneyDecimal(amount, locale)` is the inverse for an input's value: digits and the decimal
mark of the locale's price form, no symbol, no grouping (`1299,00`). It writes the amount's own
scale, and `parseAmount` takes the currency's places: for an amount held at more of them
(`fromMinor(2, 'USD', 6)` writes `0.000002`) pass `parseAmount(text, { currency, locale, scale: 6 })`,
and the round trip holds in every locale `Intl` knows. An amount too large to hold is refused as
typed text too: `X_MONEY_INPUT_INVALID`.

The error's `cause` is the developer's English in every locale. `amountRefusal(error)` is the same
reason as data, and `@ultimat3/i18n` ships a sentence for each in `en`, `es`, `pt-BR` and `ro`:

```ts
import type { Translator } from '@ultimat3/i18n';
import { amountRefusal, type Money, parseAmount } from '@ultimat3/money';

const priceOf = (text: string, t: Translator): Money | string => {
  try {
    return parseAmount(text, { currency: 'USD', locale: 'en' });
  } catch (error) {
    const refusal = amountRefusal(error);
    if (refusal === undefined) throw error;
    return t(`money.refused.${refusal.reason}`, refusal.values); // “.” is there twice. …
  }
};
```

| `reason` | `values` | When |
|---|---|---|
| `notText` | | not a string at all |
| `noDigits` | | no digit in it |
| `unexpectedMark` | `mark` | a character the locale does not use in a number |
| `repeatedDecimalMark` | `mark` | a second decimal mark |
| `groupAfterDecimalMark` | `mark` | a group mark after the decimal mark |
| `misplacedGroupMark` | `mark` | group marks where the locale puts none |
| `secondSign` | `mark` | a minus inside the accounting parentheses |
| `tooManyDecimals` | `digits`, `places`, `currency` | more decimals than the currency, or the named `scale`, takes |
| `tooLarge` | | past what an amount can hold |

`mark` is the character, or its number (`U+0007`) where it would draw nothing.

## Every export

`src/index.ts`, explicit. As of 2026-12; `CURRENCIES` holds 53 ISO-4217 rows.

| Module | Exports |
|---|---|
| build and read (`money.ts`) | `Money` · `fromMinor(minor, currency, scale?)` · `fromDecimal(text, currency, { scale?, rounding? })` · `zero(currency)` · `toDecimalString` · `toDecimalNumber` (approximate: a chart axis or a sort key) · `isMoney` · `equals` · `currencyOf` · `formatMoneyDebug` (`EUR 1299`, `USD 2e-6`: logs and JSON columns) · `FromDecimalOptions` |
| arithmetic (`arithmetic.ts`) | `add` · `subtract` · `sum(amounts, currency?)` · `multiply(m, factor, mode?)` · `divide(m, divisor, mode?)` · `negate` · `absolute` · `compare` (`-1 \| 0 \| 1`) · `isZero` · `isNegative` · `isPositive` · `greaterThan` · `lessThan` · `min` · `max` · `assertSameCurrency` |
| split (`allocate.ts`) | `allocate(m, parts)` · `allocateByRatios(m, ratios)` · `allocateByPercentages(m, percentages)` · `MAX_ALLOCATION_PARTS` (1,000,000) |
| format (`format.ts`) | `formatMoney(m, locale, options?)` · `formatMoneyParts` (`Intl.NumberFormatPart[]`, for styling the symbol apart) · `formatMoneyDecimal` · `FormatMoneyOptions` (`display`, `accounting`, `trimZeroFraction`, `fractionDigits`, `grouping`) · `MAX_FRACTION_DIGITS` (100) |
| input (`parse-input.ts`, `amount-refusal.ts`) | `parseAmount` · `ParseAmountOptions` · `amountRefusal(error)` (`undefined` for any other error) · `AmountRefusal` (`reason`, `values`) · `AmountRefusalReason` |
| currencies (`currency.ts`) | `CURRENCIES` · `currencyCodes()` · `currencyInfo(code)` · `CurrencyInfo` (`code`, `exponent`, `name`) · `CurrencyCode` · `registerCurrency` · `isValidCurrency` · `assertCurrency` · `exponentOf` (digits) · `scaleOf` (multiplier: 100 for EUR) |
| scale (`scale.ts`, `rescale.ts`) | `moneyScale(m)` (digits, the amount's own) · `commonScale(a, b)` (the finer) · `minorAt(m, scale)` (widening only, a `bigint`) · `rescale(m, scale, mode?)` |
| rounding (`rounding.ts`) | `RoundingMode` · `ROUNDING_MODES` (`half-up`, `half-even`, `down`, `up`) · `DEFAULT_ROUNDING` (`half-up`) · `roundToInteger(value, mode?)` · `roundToDigits(value, digits, mode?)` — exact on the decimal the number names: `roundToDigits(1.005, 2)` is `1.01` |
| conversion (`convert.ts`, `factor.ts`) | `convert` · `convertWith` · `fixedRateProvider` · `RateProvider` · `ExchangeRate` · `ConvertedMoney` · `ConvertOptions` · `Fraction` |
| errors (`errors.ts`) | `MoneyError` · `MoneyErrorCode` · five refusal builders, each returning the `MoneyError` this package throws for that case (code, cause, `fix:`): `moneyNotInteger`, `decimalTooPrecise`, `decimalNotNumeric`, `currencyUnknown`, `rateUnusable` |

## Errors

| Code | When |
|---|---|
| `X_MONEY_NOT_INTEGER` | fractional minor units, a decimal string more precise than the scale, or a `rescale` that would drop a digit with no mode named |
| `X_MONEY_SCALE_INVALID` | a scale that is not a whole number of decimal places in 0…15, or a widening whose result no longer fits a safe integer |
| `X_CURRENCY_UNKNOWN` | a code neither shipped nor registered by this process — `currencyCodes()` is the list |
| `X_CURRENCY_MISMATCH` | arithmetic across two currencies |
| `X_ALLOCATION_INVALID` | bad part count, empty/negative/all-zero ratios, percentages ≠ 100 |
| `X_MONEY_NOT_DECIMAL` | `fromDecimal` handed a non-string or a string that is not a plain decimal |
| `X_RATE_MISSING` | no rate for the pair — never assumes parity — or one whose `rate`, `at` or `ratio` is unusable (`rateUnusable`) |
| `X_CURRENCY_INVALID` | a `registerCurrency` declaration that cannot become a currency (the rules above) |
| `X_CURRENCY_REDEFINED` | one code registered twice with different meanings, or a shipped ISO row redefined |
| `X_MONEY_INPUT_INVALID` | `parseAmount` could not read the typed text in that locale — nothing rounded or guessed; `amountRefusal(error)` says which rule it broke |

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `MoneyError` | any `MoneyErrorCode` — the codes in the table above | `src/errors.ts` |

## Why it exists

Every money bug in production is one of three things: a float, a missing currency, or a
lost cent in a split. This package makes all three unrepresentable rather than discouraged.
