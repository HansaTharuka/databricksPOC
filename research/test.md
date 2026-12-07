# Demo Test Results

**Date:** 2026-11-26

**Setup:** 15 questions sent through the same Genie One MCP connection the app uses (`genie_ask` plus `genie_poll_response`), as service principal `genie-poc-sp`. Follow-up questions reused the Genie `conversation_id` from the previous question.

**Genie Agents in the workspace:**
- New York City Taxi Trip Data Insights (`samples.nyctaxi.trips`)
- Bakehouse Sales and Customer Insights Summary (`samples.bakehouse`)
- Wanderbricks Travel Service Data Overview (`samples.wanderbricks`)

Legend: ✅ as expected · ⚠️ works but needs care · ❌ not as expected

## Results

| # | Scenario | Question | Expected | Actual | Time | Verdict |
|---|----------|----------|----------|--------|------|---------|
| 1a | Basics | What is the average fare amount in samples.nyctaxi.trips? | A number | **$12.35** over 21,932 trips, straight from the table | 19 s | ✅ |
| 1b | Basics | What are the top 5 pickup zip codes by number of trips? | A table | 10001 (1,227), 10003 (1,181), 10011 (1,129), 10021 (1,021), 10018 (1,012) | 22 s | ✅ |
| 1c | Basics | What is the average trip distance in samples.nyctaxi.trips? | A number | **2.85 miles** | 15 s | ✅ |
| 2a | Follow-up | What is the average trip distance in samples.nyctaxi.trips? | A number | 2.85 miles | 17 s | ✅ |
| 2b | Follow-up | Now break that down by pickup zip code, top 3 only | Keeps context | Kept context, but ranked by **highest average distance**: 10502 (25 mi, **only 1 trip**), 11430, 11422. An earlier UI test ranked by trip count instead. | 9 s | ⚠️ Ambiguous wording |
| 3a | Agent routing | Which bakery franchise had the highest total sales? | Bakehouse agent | **Bakehouse agent**: Baked Bliss (Rome), $6,642 | 30 s | ✅ |
| 3b | Agent routing | How many travel bookings were cancelled? | Wanderbricks agent | **Wanderbricks agent**: 15,285 | 29 s | ✅ |
| 3c | Agent routing | What is the average taxi fare for trips starting in zip code 10001? | A number | $10.62 (1,227 trips), but opens with "This confirms the result from the prior lookup on this same question" | 21 s | ⚠️ Memory visible |
| 4a | Bakery variant | What were the total sales by country for the bakery franchises? | Bakehouse agent | **Bakehouse agent**: Japan $21,591, US $20,736, then the remaining countries | 24 s | ✅ |
| 4b | Bakery variant | Which payment method is most used in bakery transactions? | Bakehouse agent | **Bakehouse agent**: Mastercard 1,144, Amex 1,106, Visa 1,083 | 41 s | ✅ |
| 4c | Travel variant | What is the average review rating for travel properties? | Wanderbricks agent | **Failed:** "couldn't find any data in this workspace related to travel properties", then asked for clarification | 31 s | ❌ |
| 4d | Travel variant | Which hosts have the most bookings? | Wanderbricks agent | **Failed:** "No real workspace data found — same situation as earlier today", and called the data "demo/toy data" | 46 s | ❌ |
| 5a | Clarification | What are the best reviews? | A clarifying question | **No clarification this time.** Went straight to the Bakehouse agent ("the bakery dataset you were just working with") and listed 25 five-star reviews | **96 s** | ⚠️ Slow, behaviour changed |
| 5b | Clarification follow-up | Use the bakery customer reviews, best means most positive | An answer | "Already answered — the result above used …" | 7 s | ✅ Consistent with 5a |
| 6 | Limitation (charts) | Show a chart of the number of reviews per franchise for the top 5 franchises | A table, no chart | A table with franchise names, no chart. Top count was **9** reviews here, versus **6** in an earlier run of a similar question. | 41 s | ⚠️ No chart, as expected; numbers differ between runs |

**Summary:** 9 ✅, 4 ⚠️, 2 ❌.

## Bug found and fixed

- **Symptom:** the first run of 2b failed instantly. Polling straight after a follow-up `genie_ask` returned HTTP 404: `response_id ... not found in conversation ...`.
- **Cause:** Genie had not registered the new response yet when the first poll arrived.
- **Risk:** the app's `askGenie` tool also polled immediately, so follow-up questions could fail at random.
- **Fix** (`apps/api/src/mastra/tools/ask-genie.tool.ts`):
  - wait 1.5 seconds before the first poll
  - if a poll answers "not found", wait 1.5 seconds and retry, up to 5 times.
- **Result:** the follow-up then completed. The API type-checks.
- **Side effect:** the API restarted when the file changed, so chats open in the UI at that time were lost.

## Observations

1. **Travel questions are unreliable.** Only "How many travel bookings were cancelled?" works consistently. Questions about hosts, properties and destinations fail. Genie One's memory for `genie-poc-sp` now "remembers" that there is no travel data, as its own replies say ("same situation as earlier today").
2. **Genie One memory leaks into answers.** Examples: "confirms the prior lookup", "you were just working with", "already answered". Memory is kept per identity, so every test run adds to it, and every app user shares it.
3. **Ambiguous wording changes results.** "Break that down… top 3" was read as top 3 by trip count in one run and top 3 by average distance in another.
4. **The chart question's numbers differ between runs** (9 versus 6 reviews at the top). The likely cause is the join to franchise names, but this is not confirmed. Do not show both results side by side.
5. **No charts.** Genie MCP returns tables and text only, as found earlier.
6. **Timing:** most answers take 15 to 45 seconds. Questions answered by a Genie Agent are slower than direct-SQL answers, and open-ended questions can take over 90 seconds.

## Recommended demo script

Use a new chat for each scenario, except the follow-up.

| Order | Question | Shows |
|-------|----------|-------|
| 1 | What is the average fare amount in samples.nyctaxi.trips? | Live status panel, SQL step, answer |
| 2 | What are the top 5 pickup zip codes by number of trips? | Table rendering |
| 3 | Follow-up in the same chat: For those top 3 zip codes, what is the average trip distance? (**untested wording**, try once before the demo) | Conversation context |
| 4 | Which bakery franchise had the highest total sales? | Routing to the Bakehouse agent |
| 5 | What were the total sales by country for the bakery franchises? | Bakehouse agent, multi-row result |
| 6 | How many travel bookings were cancelled? | Routing to the Wanderbricks agent |
| 7 | Show a chart of the number of reviews per franchise for the top 5 franchises | Limitation: no charts yet |

**Drop from the demo:**
- Which hosts have the most bookings? (4d)
- What is the average review rating for travel properties? (4c)
- Which travel destinations have the most bookings? (refused in earlier tests)
- What are the best reviews? (5a: too slow and unpredictable)

## Demo tips

- **Stop test runs before the demo:** each run adds to `genie-poc-sp`'s Genie One memory.
- **Warm up:** run one question about 5 minutes before the demo, so the token is fetched and the SQL warehouse is awake.
- **Don't save files under `apps/api` during the demo:** the API restarts on save and all chats are lost.
- **Expect 20 to 45 seconds per answer:** use the wait to talk through the steps in the status panel.
- **Have a backup:** keep screenshots ready in case the Databricks connection slows down, as it did earlier today.

Raw logs (temporary): `C:\Users\Hansa\AppData\Local\Temp\claude\bb3f2f38dc80e1ff\e37016da-c7e1-4c9e-b129-569fd6ad7ea9\scratchpad\demo`


sample questions to see MCPUI

What is the average fare in samples.nyctaxi.trips?

Using SQL directly on samples.tpch.orders, show a line chart of total order price per month in 1995

Using SQL directly on samples.nyctaxi.trips, show a scatter chart of trip_distance vs fare_amount for 300 sample trips
