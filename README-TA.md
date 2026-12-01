# EGO AI III — Mathematics Engine Draft (தமிழ்)

இந்த branch-ல் உள்ளவை ஆய்வு மற்றும் சோதனைக்கான draft கோப்புகள் மட்டுமே.

## கோப்புகள்
- supabase/functions/_shared/math-engine.ts — AI API இல்லாத pure Mathematics scoring helper.
- supabase/functions/tests/math-engine-test.ts — Deno unit tests.
- supabase/functions/combine-signal-v17-draft/INTEGRATION.md — தற்போதைய combine-signal v16-ஐ பாதுகாத்து, v17 Mathematics-only preview-ஐ இணைப்பதற்கான திட்டம்.

## எட்டு scoring பகுதிகள்
| பகுதி | அதிகபட்ச மதிப்பெண் |
|---|---:|
| Trend | 20 |
| Support / Resistance | 15 |
| RSI + MACD Momentum | 15 |
| Volume activity proxy | 10 |
| ATR volatility | 10 |
| Fibonacci + Price Action | 10 |
| உண்மையான Risk / Reward | 10 |
| கடைசி 100 Loss-களில் மீண்டும் தோன்றும் loss-pattern learning | 10 |
| மொத்தம் | 100 |

## பாதுகாப்பு
- இது production-ல் deploy செய்யப்படவில்லை.
- Supabase Database அல்லது Edge Functions-ல் மாற்றம் செய்யப்படவில்லை.
- பழைய scanner, cron, paper-trading கணக்குகள், trade history மாற்றப்படவில்லை.
- Binance real orders இல்லை.
- உண்மையில் கிடைக்கும் loss எண்ணிக்கையே காட்டப்படும்; 100 என்று ஊகிக்கப்படாது.
- Candle volume-ஐ order-book liquidity என்று தவறாகக் குறிப்பிடாது.
- Deno tests இங்கு இயக்கப்படவில்லை; GitHub draft save மட்டுமே செய்யப்படுகிறது.

## சோதனை
Deno உள்ள development சூழலில்:
deno test supabase/functions/tests/math-engine-test.ts

Supabase வழிகாட்டி pure business logic-ஐ தனி module-ஆகவும் Deno tests-ஐ தனி tests folder-ஆகவும் வைக்க பரிந்துரைக்கிறது.
