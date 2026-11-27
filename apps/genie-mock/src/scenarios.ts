/**
 * Canned Genie answers, chosen by keywords in the question (first match wins).
 * Edit or add scenarios here. Times are in milliseconds from `genie_ask` and are
 * multiplied by MOCK_TIME_SCALE.
 *
 * Step text follows the real Genie formats:
 *   "Thinking: ..."            reasoning; also shown in the <details> block
 *   "Running SQL: <sql>"       a query started
 *   "Query result: ..."        must contain "Query returned N rows" to get a row count label
 */

export interface ScenarioContext {
  question: string;
  /** Base URL used for links, e.g. http://localhost:8090 */
  baseUrl: string;
  workspaceId: string;
  isFollowUp: boolean;
}

export interface Scenario {
  name: string;
  match: RegExp;
  /** Time until the response leaves `in_progress`. */
  durationMs: number;
  status: 'completed' | 'failed' | 'incomplete';
  steps: Array<{ atMs: number; text: string }>;
  query?: {
    sql: string;
    columns: Array<{ name: string; type_text: string }>;
    rows: string[][];
  };
  /** Markdown for `final_answer`. */
  answer: (ctx: ScenarioContext) => string;
}

const agentLink = (ctx: ScenarioContext, roomId: string, title: string) =>
  `[${title}](${ctx.baseUrl}/genie/rooms/${roomId}?isDbOne=true&utm_source=one-chat&o=${ctx.workspaceId})`;
const tableLink = (ctx: ScenarioContext, path: string) =>
  `[${path}](${ctx.baseUrl}/explore/data/${path.replace(/\./g, '/')}?isDbOne=true&utm_source=one-chat&o=${ctx.workspaceId})`;

const TAXI_ROOM = '01f1e986d1ae1d009f3be83f15aca3e9';
const BAKERY_ROOM = '01f1e98a7c2b1f3e8d4a6b5c9e0f1a2b';

export const scenarios: Scenario[] = [
  {
    name: 'failure',
    match: /\b(fail|error|broken)\b/i,
    durationMs: 4000,
    status: 'failed',
    steps: [{ atMs: 1500, text: 'Thinking: Looking for a table that can answer this question.' }],
    answer: () =>
      'Genie could not complete this request: the SQL warehouse returned an error (`[MOCK] Warehouse unavailable`). Please try again later.',
  },
  {
    name: 'slow (exceeds the default 180 s API timeout)',
    match: /\b(slow|timeout|time out)\b/i,
    durationMs: 240_000,
    status: 'completed',
    steps: [
      { atMs: 3000, text: 'Thinking: This needs a large scan, so it will take a while.' },
      { atMs: 60_000, text: 'Running SQL: SELECT COUNT(*) FROM samples.nyctaxi.trips CROSS JOIN samples.nyctaxi.trips' },
    ],
    answer: () => 'The slow query finished. **481,012,624** combined rows.',
  },
  {
    name: 'no data',
    match: /\b(travel|hosts?|propert(y|ies)|destinations?)\b/i,
    durationMs: 7000,
    status: 'completed',
    steps: [{ atMs: 2500, text: 'Thinking: Searching the workspace for tables about travel properties and hosts.' }],
    answer: () =>
      "I couldn't find any data in this workspace related to that. Could you tell me which catalog or table holds it?",
  },
  {
    name: 'bakery (Genie Agent)',
    match: /\b(bakery|bakehouse|franchises?|sales)\b/i,
    durationMs: 9000,
    status: 'completed',
    steps: [
      {
        atMs: 2000,
        text: "Thinking: There's a dedicated Genie space for bakery data — **Bakehouse Sales and Customer Insights Summary** — so I'll ask it.",
      },
    ],
    answer: (ctx) =>
      `## Top Franchise by Total Sales\n\n**Baked Bliss** (Rome) had the highest total sales at **$6,642**.\n\n| franchise_name | city | total_sales |\n| --- | --- | --- |\n| Baked Bliss | Rome | 6642 |\n| Golden Crumbs | Tokyo | 6118 |\n| Sweet Corner | Austin | 5907 |\n\nBased on \`samples.bakehouse.sales_transactions\`:citation[sales_transactions] ${agentLink(ctx, BAKERY_ROOM, 'Bakehouse Sales and Customer Insights Summary')}`,
  },
  {
    name: 'top zip codes (Genie Agent)',
    match: /\bzip/i,
    durationMs: 10_000,
    status: 'completed',
    steps: [
      {
        atMs: 2000,
        text: "Thinking: There's a dedicated Genie space for this table — **New York City Taxi Trip Data Insights** — described as the official source for pickup/dropoff zip code questions, so I'll query it directly.",
      },
    ],
    answer: (ctx) =>
      `## Top Pickup Zip Codes by Trip Volume\n\nZip code **10001** (Chelsea/Midtown South) leads with **1,227 trips**, followed by **10003** (East Village) at **1,181 trips**, and **10011** (Chelsea) at **1,129 trips**.\n\n| pickup_zip | trip_count |\n| --- | --- |\n| 10001 | 1227 |\n| 10003 | 1181 |\n| 10011 | 1129 |\n| 10021 | 1021 |\n| 10018 | 1012 |\n\nThese Manhattan zip codes sit close together in \`samples.nyctaxi.trips\`. ${agentLink(ctx, TAXI_ROOM, 'New York City Taxi Trip Data Insights')}`,
  },
  {
    name: 'average fare (direct SQL)',
    match: /\bfare/i,
    durationMs: 8000,
    status: 'completed',
    steps: [
      { atMs: 1500, text: 'Thinking: `samples.nyctaxi.trips` has a `fare_amount` column, so I can average it directly.' },
      { atMs: 3500, text: 'Running SQL: SELECT AVG(fare_amount) AS avg_fare_amount, COUNT(*) AS num_trips FROM samples.nyctaxi.trips' },
      { atMs: 6000, text: 'Query result: Query returned 1 rows: avg_fare_amount=12.348726974284153, num_trips=21932' },
    ],
    query: {
      sql: 'SELECT AVG(fare_amount) AS avg_fare_amount, COUNT(*) AS num_trips FROM samples.nyctaxi.trips',
      columns: [
        { name: 'avg_fare_amount', type_text: 'DOUBLE' },
        { name: 'num_trips', type_text: 'BIGINT' },
      ],
      rows: [['12.348726974284153', '21932']],
    },
    answer: (ctx) =>
      `The average fare amount across all **21,932** trips in \`samples.nyctaxi.trips\` is **$12.35**.\n\n| avg_fare_amount | num_trips |\n| --- | --- |\n| 12.348726974284153 | 21932 |\n\n${tableLink(ctx, 'samples.nyctaxi.trips')}`,
  },
  {
    name: 'average distance (direct SQL)',
    match: /\bdistance/i,
    durationMs: 8000,
    status: 'completed',
    steps: [
      { atMs: 1500, text: 'Thinking: `samples.nyctaxi.trips` has a `trip_distance` column, so I can average it directly.' },
      { atMs: 3500, text: 'Running SQL: SELECT AVG(trip_distance) AS avg_trip_distance, COUNT(*) AS num_trips FROM samples.nyctaxi.trips' },
      { atMs: 6000, text: 'Query result: Query returned 1 rows: avg_trip_distance=2.852829199343423, num_trips=21932' },
    ],
    query: {
      sql: 'SELECT AVG(trip_distance) AS avg_trip_distance, COUNT(*) AS num_trips FROM samples.nyctaxi.trips',
      columns: [
        { name: 'avg_trip_distance', type_text: 'DOUBLE' },
        { name: 'num_trips', type_text: 'BIGINT' },
      ],
      rows: [['2.852829199343423', '21932']],
    },
    answer: (ctx) =>
      `The average trip distance across all **21,932** trips in \`samples.nyctaxi.trips\` is **2.85 miles**.\n\n| avg_trip_distance | num_trips |\n| --- | --- |\n| 2.852829199343423 | 21932 |\n\n${tableLink(ctx, 'samples.nyctaxi.trips')}`,
  },
  {
    name: 'default',
    match: /[\s\S]*/,
    durationMs: 6000,
    status: 'completed',
    steps: [
      { atMs: 1500, text: 'Thinking: Picking a sample table that fits the question.' },
      { atMs: 3000, text: 'Running SQL: SELECT category, COUNT(*) AS row_count FROM mock.demo.items GROUP BY category ORDER BY row_count DESC LIMIT 3' },
      { atMs: 4500, text: 'Query result: Query returned 3 rows: category=alpha, row_count=42' },
    ],
    query: {
      sql: 'SELECT category, COUNT(*) AS row_count FROM mock.demo.items GROUP BY category ORDER BY row_count DESC LIMIT 3',
      columns: [
        { name: 'category', type_text: 'STRING' },
        { name: 'row_count', type_text: 'BIGINT' },
      ],
      rows: [
        ['alpha', '42'],
        ['beta', '17'],
        ['gamma', '5'],
      ],
    },
    answer: (ctx) =>
      `**[MOCK]** ${ctx.isFollowUp ? 'Follow-up' : 'Question'} received: _${ctx.question.replace(/[_*]/g, '')}_\n\nDummy result: **alpha** leads with **42** rows.\n\n| category | row_count |\n| --- | --- |\n| alpha | 42 |\n| beta | 17 |\n| gamma | 5 |`,
  },
];

export function pickScenario(question: string): Scenario {
  return scenarios.find((s) => s.match.test(question)) ?? scenarios[scenarios.length - 1];
}
