import { getProfiles } from "wreq-js";
import { DEFAULT_BROWSER } from "./constants";

/** Get the latest Chrome profile available in wreq-js. */
export function getLatestChromeProfile(
  listProfiles: () => string[] = getProfiles,
): string {
  const chromes = listProfiles()
    .filter((profile) => profile.startsWith("chrome_"))
    .sort();

  return chromes[chromes.length - 1] ?? DEFAULT_BROWSER;
}

/** Latest desktop profile of a family, e.g. "firefox" → firefox_151, "safari" → safari_26.4. */
export function getLatestProfile(
  family: string,
  listProfiles: () => string[] = getProfiles,
): string | undefined {
  const pattern = new RegExp(`^${family}_\\d[\\d.]*$`);
  return listProfiles()
    .filter((profile) => pattern.test(profile))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .at(-1);
}
