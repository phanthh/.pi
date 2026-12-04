/**
 * web_search — minimal SearXNG search tool.
 * Base URL from ~/.pi/agent/web-search.json ({ "searxngBaseUrl": ... }),
 * else SEARXNG_URL env, else http://localhost:8888.
 * Requests are spaced globally across pi processes (see throttle.ts).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ExtensionAPI,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { throttle } from "./throttle.ts";

const DEFAULT_BASE_URL = "http://localhost:8888";
const DEFAULT_MAX_RESULTS = 8;
const MAX_RESULTS_LIMIT = 50;
const TIMEOUT_MS = 15_000;
const DEFAULT_MIN_INTERVAL_MS = 1_500;
// Engines that honor the `site:` operator. Bing (our default) ignores it and
// returns off-domain junk. Google CSE is disabled for general queries (shared
// quota → 429 under bursts) but stays selectable per request.
const DEFAULT_SITE_ENGINES = "google cse,duckduckgo web";
// Retried once when default engines report failures (duckduckgo parsing
// errors, seznam rate limits). Only on failure: Google CSE quota is shared.
const DEFAULT_FALLBACK_ENGINES = "google cse";
// Domains that are aliases of each other for result filtering.
const DOMAIN_ALIASES: Record<string, string[]> = {
	"x.com": ["x.com", "twitter.com"],
	"twitter.com": ["x.com", "twitter.com"],
};
const SITE_OPERATOR = /(?:^|\s)site:([^\s)]+)/gi;

interface SearchResult {
	title: string;
	url: string;
	content?: string;
	engine?: string;
	publishedDate?: string;
}

interface SearchDetails {
	query: string;
	count: number;
	results: SearchResult[];
	answers?: string[];
	suggestions?: string[];
	engineFailures?: string[];
	fallbackEngines?: string;
}

function readConfig(): Record<string, unknown> {
	try {
		return JSON.parse(
			readFileSync(join(getAgentDir(), "web-search.json"), "utf-8"),
		);
	} catch {
		return {};
	}
}

function resolveBaseUrl(config: Record<string, unknown>): string {
	const configured =
		typeof config.searxngBaseUrl === "string" && config.searxngBaseUrl
			? config.searxngBaseUrl
			: process.env.SEARXNG_URL || DEFAULT_BASE_URL;
	return configured.replace(/\/+$/, "");
}

/** Min spacing between request starts across all pi processes on this host. */
function resolveMinInterval(config: Record<string, unknown>): number {
	const env = Number(process.env.PI_WEB_SEARCH_MIN_INTERVAL_MS);
	if (process.env.PI_WEB_SEARCH_MIN_INTERVAL_MS && Number.isFinite(env))
		return Math.max(0, env);
	return typeof config.minIntervalMs === "number" &&
		Number.isFinite(config.minIntervalMs)
		? Math.max(0, config.minIntervalMs)
		: DEFAULT_MIN_INTERVAL_MS;
}

function resolveSiteEngines(config: Record<string, unknown>): string {
	return typeof config.siteEngines === "string" && config.siteEngines
		? config.siteEngines
		: DEFAULT_SITE_ENGINES;
}

function resolveFallbackEngines(config: Record<string, unknown>): string {
	return typeof config.fallbackEngines === "string"
		? config.fallbackEngines
		: DEFAULT_FALLBACK_ENGINES;
}

function normalizeDomain(value: string): string {
	return value
		.trim()
		.replace(/^https?:\/\//i, "")
		.replace(/^www\./i, "")
		.replace(/\/.*$/, "")
		.toLowerCase();
}

/** Domains named by `site` param + `site:` operators in the query. */
function collectSites(query: string, site: string | undefined): string[] {
	const domains = new Set<string>();
	if (site) domains.add(normalizeDomain(site));
	for (const match of query.matchAll(SITE_OPERATOR)) {
		domains.add(normalizeDomain(match[1]));
	}
	domains.delete("");
	return [...domains];
}

function matchesSites(url: string, sites: string[]): boolean {
	const host = hostname(url).toLowerCase();
	return sites.some((site) =>
		(DOMAIN_ALIASES[site] ?? [site]).some(
			(domain) => host === domain || host.endsWith(`.${domain}`),
		),
	);
}

function asStrings(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out = value.filter(
		(v): v is string => typeof v === "string" && v.trim().length > 0,
	);
	return out.length > 0 ? out : undefined;
}

function snippet(value: string | undefined, max = 240): string | undefined {
	if (!value) return undefined;
	const compact = value.replace(/\s+/g, " ").trim();
	return compact.length <= max ? compact : `${compact.slice(0, max - 1)}…`;
}

function hostname(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return url;
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the web using a local SearXNG instance. Returns titles, URLs, and snippets. Use web_fetch to read page contents. " +
			"Restrict to one domain with `site` (or `site:` in query): routed to engines that honor it and results filtered to that domain. " +
			'X/Twitter posts: site: "x.com" (matches twitter.com too); then web_fetch the x.com/<user>/status/<id> URLs to read full posts.',
		promptSnippet:
			'web_search(query, max_results?, site?): search web via local SearXNG; site: "x.com" searches X/Twitter posts; use web_fetch to read pages',

		parameters: Type.Object({
			query: Type.String({ description: "Search query" }),
			max_results: Type.Optional(
				Type.Number({
					description: `Max results. Default: ${DEFAULT_MAX_RESULTS}`,
					minimum: 1,
					maximum: MAX_RESULTS_LIMIT,
				}),
			),
			categories: Type.Optional(
				Type.String({
					description:
						"Comma-separated SearXNG categories (e.g. general, it, science, news)",
				}),
			),
			time_range: Type.Optional(
				Type.Union(
					[Type.Literal("day"), Type.Literal("month"), Type.Literal("year")],
					{ description: "Restrict results to time range" },
				),
			),
			page: Type.Optional(
				Type.Number({ description: "Result page. Default: 1", minimum: 1 }),
			),
			site: Type.Optional(
				Type.String({
					description:
						'Restrict results to a domain, e.g. "x.com" (X/Twitter posts), "github.com", "news.ycombinator.com"',
				}),
			),
			engines: Type.Optional(
				Type.String({
					description:
						'Advanced: comma-separated SearXNG engines override, e.g. "google cse", "duckduckgo web"',
				}),
			),
		}),

		async execute(_toolCallId, params, signal) {
			const config = readConfig();
			const baseUrl = resolveBaseUrl(config);
			const maxResults = Math.min(
				MAX_RESULTS_LIMIT,
				Math.max(1, Math.floor(params.max_results ?? DEFAULT_MAX_RESULTS)),
			);

			const sites = collectSites(params.query, params.site);
			const query =
				params.site &&
				!new RegExp(`site:${normalizeDomain(params.site)}`, "i").test(
					params.query,
				)
					? `site:${normalizeDomain(params.site)} ${params.query}`
					: params.query;
			const engines =
				params.engines ||
				(sites.length > 0 ? resolveSiteEngines(config) : undefined);

			const searchOnce = async (engineList: string | undefined) => {
				const url = new URL("search", `${baseUrl}/`);
				url.searchParams.set("q", query);
				if (engineList) url.searchParams.set("engines", engineList);
				url.searchParams.set("format", "json");
				url.searchParams.set(
					"pageno",
					String(Math.max(1, Math.floor(params.page ?? 1))),
				);
				if (params.categories)
					url.searchParams.set("categories", params.categories);
				if (params.time_range)
					url.searchParams.set("time_range", params.time_range);

				await throttle(resolveMinInterval(config), signal);

				let response: Response;
				try {
					response = await fetch(url, {
						headers: { Accept: "application/json" },
						signal: AbortSignal.any([
							AbortSignal.timeout(TIMEOUT_MS),
							...(signal ? [signal] : []),
						]),
					});
				} catch (err) {
					if (signal?.aborted) throw err;
					const message = err instanceof Error ? err.message : String(err);
					if (/fetch failed|ECONNREFUSED/.test(message)) {
						throw new Error(
							`Search backend down: could not connect to SearXNG at ${baseUrl}. Check docker compose service is running. This is NOT "no results".`,
						);
					}
					if (err instanceof Error && err.name === "TimeoutError") {
						throw new Error(
							`Search backend down: SearXNG at ${baseUrl} did not answer within ${TIMEOUT_MS / 1000}s. This is NOT "no results".`,
						);
					}
					throw err;
				}

				if (!response.ok) {
					throw new Error(
						`Search backend error: SearXNG HTTP ${response.status} ${response.statusText}. This is NOT "no results".`,
					);
				}

				const data = (await response.json()) as {
					results?: unknown;
					answers?: unknown;
					suggestions?: unknown;
					unresponsive_engines?: unknown;
				} | null;
				if (!data || !Array.isArray(data.results)) {
					throw new Error(
						"Invalid SearXNG response: expected a results array.",
					);
				}
				const failures = Array.isArray(data.unresponsive_engines)
					? data.unresponsive_engines.flatMap((entry: unknown) =>
							Array.isArray(entry) &&
							typeof entry[0] === "string" &&
							typeof entry[1] === "string"
								? [`${entry[0]}: ${entry[1]}`]
								: [],
						)
					: [];
				return { data, results: data.results as unknown[], failures };
			};

			let fallbackUsed: string | undefined;
			const primary = await searchOnce(engines);
			const data = primary.data;
			let rawResults = [...primary.results];
			const engineFailures = [...primary.failures];
			// Default engines failed or returned nothing (duckduckgo answers bot
			// challenges with an empty HTTP 202, no failure reported) → one retry
			// on fallback engines. Not on explicit `engines`: caller chose them.
			const fallback = resolveFallbackEngines(config);
			if (
				!params.engines &&
				fallback &&
				!(engines ?? "").includes(fallback) &&
				(engineFailures.length > 0 || primary.results.length === 0)
			) {
				try {
					const extra = await searchOnce(fallback);
					// Interleave so good fallback hits are not cut by max_results.
					rawResults = Array.from(
						{ length: Math.max(rawResults.length, extra.results.length) },
						(_, i) => [rawResults[i], extra.results[i]],
					)
						.flat()
						.filter((item) => item !== undefined);
					engineFailures.push(...extra.failures);
					fallbackUsed = fallback;
				} catch (err) {
					if (signal?.aborted) throw err;
					engineFailures.push(
						`fallback ${fallback}: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}

			const seen = new Set<string>();
			const results: SearchResult[] = [];
			for (const item of rawResults) {
				if (!item || typeof item !== "object") continue;
				const r = item as Record<string, unknown>;
				if (typeof r.url !== "string" || seen.has(r.url)) continue;
				if (sites.length > 0 && !matchesSites(r.url, sites)) continue;
				seen.add(r.url);
				results.push({
					title: typeof r.title === "string" && r.title ? r.title : r.url,
					url: r.url,
					content: typeof r.content === "string" ? r.content : undefined,
					engine: typeof r.engine === "string" ? r.engine : undefined,
					publishedDate:
						typeof r.publishedDate === "string" ? r.publishedDate : undefined,
				});
				if (results.length >= maxResults) break;
			}

			const details: SearchDetails = {
				query,
				count: results.length,
				results,
				answers: asStrings(data.answers),
				suggestions: asStrings(data.suggestions),
				engineFailures,
				fallbackEngines: fallbackUsed,
			};

			const lines: string[] = [];
			if (details.answers?.length) {
				lines.push(`Answers: ${details.answers.join(" | ")}`, "");
			}
			if (results.length === 0) {
				lines.push(
					engineFailures.length
						? `SearXNG returned no results; upstream engines failed for: ${query}`
						: `No results for: ${query}`,
				);
				if (details.suggestions?.length) {
					lines.push(`Suggestions: ${details.suggestions.join(", ")}`);
				}
			} else {
				lines.push(`Search results for: ${query}`, "");
				results.forEach((r, i) => {
					lines.push(`${i + 1}. ${r.title}`);
					lines.push(`   URL: ${r.url}`);
					const s = snippet(r.content);
					if (s) lines.push(`   ${s}`);
					const meta = [r.engine, r.publishedDate].filter(Boolean).join(" · ");
					if (meta) lines.push(`   ${meta}`);
					if (i < results.length - 1) lines.push("");
				});
			}

			if (engineFailures.length) {
				lines.push("", `Engine failures: ${engineFailures.join("; ")}`);
			}
			if (fallbackUsed) {
				lines.push(`Fallback engines queried after failures/no results: ${fallbackUsed}`);
			}

			return {
				content: [{ type: "text" as const, text: lines.join("\n") }],
				details,
				isError:
					results.length === 0 &&
					!details.answers?.length &&
					engineFailures.length > 0,
			};
		},

		renderCall(args, theme) {
			const query = typeof args.query === "string" ? args.query : "...";
			return new Text(
				theme.fg("toolTitle", theme.bold("search ")) +
					theme.fg("accent", query),
				0,
				0,
			);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			if (isPartial) {
				return new Text(theme.fg("warning", "Searching…"), 0, 0);
			}
			const details = result.details as SearchDetails | undefined;
			if (!details || details.results.length === 0) {
				const message = result.content
					.filter((block) => block.type === "text")
					.map((block) => block.text)
					.join("\n");
				return new Text(
					theme.fg(result.isError ? "error" : "muted", message),
					0,
					0,
				);
			}

			const lines = [
				theme.fg("toolTitle", theme.bold(`Results (${details.count})`)),
			];
			if (details.engineFailures?.length) {
				lines.push(
					theme.fg(
						"warning",
						`Engine failures: ${details.engineFailures.join("; ")}`,
					),
				);
			}
			details.results.forEach((r, i) => {
				lines.push(
					`${i + 1}. ${theme.fg("text", r.title)} ${theme.fg("muted", "—")} ${theme.fg("accent", hostname(r.url))}`,
				);
				if (expanded) {
					lines.push(`   ${theme.fg("dim", r.url)}`);
					const s = snippet(r.content, 160);
					if (s) lines.push(`   ${theme.fg("muted", s)}`);
				}
			});
			return new Text(lines.join("\n"), 0, 0);
		},
	});
}
